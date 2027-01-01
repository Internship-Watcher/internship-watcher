-- Ties alert consent and message buttons to the linked Discord account, and reports a channel that can't send.
set local lock_timeout = '3s';

create or replace function public.alert_profile_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.discord_user_id is distinct from new.discord_user_id
    and (new.discord_user_id is null or not exists (
      select from public.alert_settings s where s.user_id = new.user_id and s.channel = 'discord'
        and s.discord_user_id = new.discord_user_id
    )) then
    perform public.alert_pause_channel(new.user_id, 'discord',
      case when new.discord_user_id is null then 'unlinked' else 'account_changed' end);
  end if;
  if old.discord_user_id is not null and old.discord_user_id is distinct from new.discord_user_id then
    -- Pausing skips alerts that are off or were never on. An open Settings page still shows the old link.
    insert into public.alert_settings as s (user_id, channel, consent_revision) values (new.user_id, 'discord', 1)
    on conflict (user_id, channel) do update set consent_revision = s.consent_revision + 1 where s.status = 'off';
  end if;
  return new;
end;
$$;

drop function public.alert_discord_action(text, text, text);
create function public.alert_discord_action(p_discord_user_id text, p_action text, p_interaction_id text, p_account text)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  caller uuid;
  existing public.alert_settings;
  changed_at timestamptz;
  result text;
begin
  if p_action is null or p_action not in ('pause_week', 'resume', 'stop')
    or p_interaction_id is null or p_interaction_id !~ '^[0-9]{5,25}$' then
    raise exception 'alert_invalid_action' using errcode = '22023';
  end if;
  insert into public.alert_discord_interactions (id) values (p_interaction_id) on conflict do nothing;
  if not found then return 'duplicate'; end if;
  select user_id into caller from public.profiles where discord_user_id = p_discord_user_id for share;
  if not found then return 'unknown_user'; end if;
  -- The button says which account its message was for. This Discord may be linked to another one by now.
  if p_account is distinct from left(encode(sha256(convert_to(caller::text, 'UTF8')), 'hex'), 32) then
    return 'other_account';
  end if;
  if p_action in ('stop', 'pause_week') then
    insert into public.alert_settings (user_id, channel) values (caller, 'discord') on conflict do nothing;
  end if;
  select * into existing from public.alert_settings where user_id = caller and channel = 'discord' for update;
  if not found then return 'off'; end if;
  changed_at := clock_timestamp();
  if p_action = 'stop' then
    update public.alert_settings set status = 'off', paused_reason = null, paused_until = null,
      consent_revision = consent_revision + 1,
      worker = null, lease_until = null, claim_kind = null, claim_through = null, tests_pending = 0
    where user_id = caller and channel = 'discord';
    perform public.alert_cancel(caller, 'discord');
    return 'off';
  end if;
  if p_action = 'pause_week' then
    if existing.discord_user_id = p_discord_user_id and (existing.status = 'active' or existing.paused_reason = 'user') then
      perform public.alert_pause_channel(caller, 'discord', 'user', changed_at + interval '7 days');
      return 'paused';
    end if;
    -- Even if there is nothing to pause, invalidate an earlier Turn on.
    update public.alert_settings set consent_revision = consent_revision + 1
    where user_id = caller and channel = 'discord';
    return case when existing.status = 'paused' then 'already_paused' else existing.status end;
  end if;
  if existing.discord_user_id is distinct from p_discord_user_id then return existing.status; end if;
  if existing.status <> 'paused' or existing.paused_reason in ('account_changed', 'unlinked', 'admin') then
    return existing.status;
  end if;
  result := case when existing.paused_reason = 'user' then 'active' else 'pending' end;
  update public.alert_settings set status = result, paused_reason = null, paused_until = null,
    consented_at = changed_at, cursor_at = changed_at,
    next_due_at = case when result = 'pending' then changed_at
      else public.alert_next_due(changed_at, existing.frequency, existing.timezone, existing.daily_hour) end
  where user_id = caller and channel = 'discord';
  return result;
end;
$$;
revoke execute on function public.alert_discord_action(text, text, text, text)
  from public, anon, authenticated, service_role, alert_sender;
grant execute on function public.alert_discord_action(text, text, text, text) to service_role;

create or replace function public.alert_tick_end(p_worker uuid, p_summary jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  refused boolean;
begin
  if p_worker is null then return; end if;
  update public.alert_settings set worker = null, lease_until = null, claim_kind = null, claim_through = null
  where worker = p_worker;
  -- Refused phone alerts wait an hour, so the runs in between can't tell. Keep saying so until one works.
  select last_summary->>'error' = 'phone_rejected' and not coalesce(p_summary ?| array['error', 'phoneSent'], false)
    and exists (select from public.alert_settings where channel = 'phone' and status = 'active')
    into refused from public.alert_control where id;
  update public.alert_control set last_tick_at = clock_timestamp(), last_summary = (
    select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) from jsonb_each(
      case when jsonb_typeof(p_summary) = 'object' then p_summary else '{}'::jsonb end
    ) where key in ('claims', 'claimErrors', 'matched', 'blocked', 'sent', 'retry', 'unknown', 'failed', 'user_blocked',
                    'not_in_server', 'channel_gone', 'device_gone', 'disabled', 'phoneSent', 'error')
      and (jsonb_typeof(value) in ('number', 'boolean') or (key = 'error' and value <@
        '["tick_failed", "phone_key_invalid", "phone_rejected", "channel_not_set_up"]'::jsonb))
  ) || case when refused then '{"error": "phone_rejected"}'::jsonb else '{}'::jsonb end where id;
end;
$$;

-- The site keeps symbols such as the + in C++, so a hidden C++ role has a different key from a C one.
create or replace function public.alert_dismissal_key(p_company text, p_title text) returns text
language sql immutable security definer set search_path = '' as $$
  select left(translate(encode(sha256(convert_to(
    array_to_json(array[public.alert_company_key(p_company), normalized])::text, 'UTF8'
  )), 'base64'), '+/', '-_'), 16)
  from (select coalesce(string_agg(case part
      when 'engineering' then 'engineer' when 'jr' then 'junior' when 'sr' then 'senior' else part end,
      ' ' order by position), '') as normalized
    from regexp_split_to_table(btrim(regexp_replace(
      lower(regexp_replace(p_title, '[[:space:]]+Job Details / .*$', '', 'i')),
      '[!"#%&''()*,./:;?@\[\\\]_{}\u00a1\u00a7\u00ab\u00b6\u00b7\u00bb\u00bf\u2010-\u2027\u2030-\u2043\u2045-\u2051\u2053-\u205e-]+', ' ', 'g')), '[[:space:]]+') with ordinality words(part, position)) title;
$$;
