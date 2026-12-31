-- The pipeline releases the new jobs worth alerting on. Anything written without that decision stays quiet.
alter table public.jobs
  add column posted_at timestamptz,
  add column alert_suppressed boolean not null default true;

create index jobs_alert_source_idx on public.jobs (id collate "C");

do $$ begin
  if not exists (select from pg_roles where rolname = 'alert_sender') then
    create role alert_sender login nobypassrls nocreatedb nocreaterole noinherit;
  end if;
end $$;
grant usage on schema public to alert_sender;

create table public.alert_settings (
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  channel text not null check (channel in ('discord', 'phone')),
  status text not null default 'off' check (status in ('off', 'pending', 'active', 'paused')),
  paused_reason text check (paused_reason in ('not_in_server', 'dm_blocked', 'unlinked',
                                               'account_changed', 'no_devices', 'user', 'admin')),
  paused_until timestamptz,
  frequency text not null default 'daily' check (frequency in ('instant', 'hourly', 'daily')),
  scope text not null default 'matches' check (scope in ('matches', 'top')),
  timezone text not null default 'UTC',
  daily_hour int not null default 9 check (daily_hour between 0 and 23),
  quiet_start int not null default 22 check (quiet_start between 0 and 23),
  quiet_end int not null default 8 check (quiet_end between 0 and 23),
  discord_user_id text,
  consent_revision int not null default 0,
  consented_at timestamptz,
  cursor_at timestamptz,
  next_due_at timestamptz,
  worker uuid,
  lease_until timestamptz,
  claim_kind text check (claim_kind in ('jobs', 'confirm', 'test')),
  claim_through timestamptz,
  test_requests timestamptz[] not null default '{}',
  tests_pending smallint not null default 0 check (tests_pending between 0 and 3),
  primary key (user_id, channel),
  check ((status = 'paused') = (paused_reason is not null)),
  check (paused_until is null or paused_reason is not distinct from 'user')
);
create index alert_settings_due_idx on public.alert_settings (next_due_at, user_id, channel)
  where status in ('active', 'pending');

create table public.alert_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  endpoint text not null,
  endpoint_hash bytea not null unique,
  p256dh text not null,
  auth text not null,
  label text not null,
  created_at timestamptz not null default now()
);
create index alert_devices_user_idx on public.alert_devices (user_id);

-- The alias dictionary contains job fingerprints only. Each person's ledger is
-- a bitmap of these aliases, split into blocks so opt-in does not cost a row
-- per job per person. All aliases for a job are marked, even outside the digest.
create table public.alert_ledger_keys (
  fingerprint bytea primary key,
  key_number bigint generated always as identity,
  touched_on date not null
);
create index alert_ledger_keys_prune_idx on public.alert_ledger_keys (touched_on);

create table public.alert_ledger (
  user_id uuid not null,
  channel text not null,
  block bigint not null,
  bits bit(2048) not null,
  touched_on date not null,
  primary key (user_id, channel, block),
  foreign key (user_id, channel) references public.alert_settings on delete cascade
) with (fillfactor = 80);
create index alert_ledger_prune_idx on public.alert_ledger (touched_on);

create table public.alert_batches (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  channel text not null,
  kind text not null check (kind in ('confirm', 'test', 'jobs')),
  consented_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (user_id, channel) references public.alert_settings on delete cascade
);
create index alert_batches_user_idx on public.alert_batches (user_id, channel);
create index alert_batches_prune_idx on public.alert_batches (created_at);

create table public.alert_deliveries (
  id bigint generated always as identity primary key,
  batch_id bigint not null references public.alert_batches on delete cascade,
  target text not null,
  payload jsonb,
  nonce text not null unique check (length(nonce) <= 25),
  worker uuid,
  state text not null default 'queued'
    check (state in ('queued', 'sending', 'sent', 'unknown', 'failed', 'cancelled')),
  due_at timestamptz not null default now(),
  send_started_at timestamptz,
  send_endpoint_hash bytea,
  attempts smallint not null default 0,
  unique (batch_id, target)
);
create index alert_deliveries_ready_idx on public.alert_deliveries (due_at, id) where state = 'queued';
create index alert_deliveries_stuck_idx on public.alert_deliveries (send_started_at) where state = 'sending';

create table public.alert_discord_interactions (
  id text primary key,
  created_at timestamptz not null default now()
);
create index alert_discord_interactions_prune_idx on public.alert_discord_interactions (created_at);

create table public.alert_control (
  id boolean primary key default true check (id),
  sends_enabled boolean not null default false,
  max_sends int not null default 100 check (max_sends between 1 and 1000),
  allowlist text[],
  pause_reason text,
  last_tick_at timestamptz,
  last_summary jsonb
);
insert into public.alert_control default values;

alter table public.alert_settings enable row level security;
alter table public.alert_devices enable row level security;
alter table public.alert_ledger_keys enable row level security;
alter table public.alert_ledger enable row level security;
alter table public.alert_batches enable row level security;
alter table public.alert_deliveries enable row level security;
alter table public.alert_control enable row level security;
alter table public.alert_discord_interactions enable row level security;

revoke all on public.alert_settings, public.alert_devices, public.alert_ledger_keys,
  public.alert_ledger, public.alert_batches, public.alert_deliveries, public.alert_control, public.alert_discord_interactions
  from public, anon, authenticated, service_role, alert_sender;
revoke all on sequence public.alert_ledger_keys_key_number_seq, public.alert_batches_id_seq,
  public.alert_deliveries_id_seq from public, anon, authenticated, service_role, alert_sender;

-- PostgreSQL resolves skipped local hours using the prior offset and repeated
-- hours using the later offset. Computing each slot in wall time sends it once.
create function public.alert_next_due(p_at timestamptz, p_frequency text, p_zone text, p_hour int)
returns timestamptz language sql stable security definer set search_path = '' as $$
  select case p_frequency
    when 'instant' then p_at + interval '1 microsecond'
    when 'hourly' then
      (date_trunc('hour', p_at at time zone p_zone) + interval '1 hour') at time zone p_zone
    when 'daily' then case when daily > p_at then daily
      else ((wall_day + 1) + make_time(p_hour, 0, 0)) at time zone p_zone end
  end
  from (select (p_at at time zone p_zone)::date as wall_day) local_day
  cross join lateral (select (wall_day + make_time(p_hour, 0, 0)) at time zone p_zone as daily) slot;
$$;

create function public.alert_is_quiet(p_at timestamptz, p_zone text, p_start int, p_end int)
returns boolean language sql stable security definer set search_path = '' as $$
  select case when p_start <= p_end then local_hour >= p_start and local_hour < p_end
              else local_hour >= p_start or local_hour < p_end end
  from (select extract(hour from p_at at time zone p_zone) as local_hour) wall;
$$;

create function public.alert_cancel(p_user uuid, p_channel text, p_target text default null)
returns void language sql security definer set search_path = '' as $$
  update public.alert_deliveries d set state = 'cancelled', payload = null, worker = null
  from public.alert_batches b
  where b.id = d.batch_id and b.user_id = p_user and b.channel = p_channel
    and d.state = 'queued' and (p_target is null or d.target = p_target);
$$;

create function public.alert_pause_channel(p_user uuid, p_channel text, p_reason text,
                                            p_until timestamptz default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.alert_settings
  set status = 'paused', paused_reason = p_reason, paused_until = p_until, tests_pending = 0,
      worker = null, lease_until = null, claim_kind = null, claim_through = null,
      consent_revision = consent_revision + 1
  where user_id = p_user and channel = p_channel and status <> 'off';
  perform public.alert_cancel(p_user, p_channel);
end;
$$;

create function public.alert_profile_changed() returns trigger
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
  return new;
end;
$$;
create trigger alert_profile_changed after update of discord_user_id on public.profiles
  for each row execute function public.alert_profile_changed();

-- A Settings page can outlive a sign-in change in another tab. Refuse it rather than change the new account.
create function public.alert_caller(p_user uuid) returns uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'alert_sign_in_required' using errcode = '42501'; end if;
  if p_user is distinct from auth.uid() then
    raise exception 'alert_account_changed' using errcode = '42501';
  end if;
  return p_user;
end;
$$;

create function public.get_alert_settings(p_user uuid) returns jsonb
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  select jsonb_build_object(
    'discordLinked', exists (select from public.profiles where user_id = caller.id and discord_user_id is not null),
    'channels', (select jsonb_agg(jsonb_build_object(
      'channel', c.channel, 'status', coalesce(s.status, 'off'),
      'consentRevision', coalesce(s.consent_revision, 0), 'pausedReason', s.paused_reason, 'pausedUntil', s.paused_until,
      'frequency', coalesce(s.frequency, 'daily'), 'scope', coalesce(s.scope, 'matches'),
      'timezone', coalesce(s.timezone, 'UTC'), 'dailyHour', coalesce(s.daily_hour, 9),
      'quietStart', coalesce(s.quiet_start, 22), 'quietEnd', coalesce(s.quiet_end, 8)
    ) order by c.channel)
    from (values ('discord'), ('phone')) c(channel)
    left join public.alert_settings s on s.user_id = caller.id and s.channel = c.channel),
    'devices', coalesce((select jsonb_agg(jsonb_build_object(
      'id', d.id, 'label', d.label, 'createdAt', d.created_at, 'endpointHash', encode(d.endpoint_hash, 'hex')
    ) order by d.created_at, d.id) from public.alert_devices d where d.user_id = caller.id), '[]'::jsonb)
  )
  from (select public.alert_caller(p_user) as id) caller;
$$;

-- p_enabled is true for Turn on, false for Turn off and null for a schedule edit, which keeps the status.
create function public.set_alert_channel(p_user uuid, p_channel text, p_enabled boolean, p_frequency text, p_scope text,
  p_timezone text, p_daily_hour int, p_quiet_start int, p_quiet_end int,
  p_consent_revision int default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  caller uuid := public.alert_caller(p_user);
  linked text;
  existing public.alert_settings;
  changed_at timestamptz;
  new_consent boolean;
begin
  if p_channel is null or p_channel not in ('discord', 'phone')
    or p_frequency is null or p_frequency not in ('instant', 'hourly', 'daily')
    or p_scope is null or p_scope not in ('matches', 'top')
    or p_daily_hour is null or p_daily_hour not between 0 and 23
    or p_quiet_start is null or p_quiet_start not between 0 and 23
    or p_quiet_end is null or p_quiet_end not between 0 and 23
    or not exists (select from pg_timezone_names where name = p_timezone)
  then raise exception 'alert_invalid_settings' using errcode = '22023'; end if;

  -- Follow the account/link update lock order. Device moves lock phone settings.
  select discord_user_id into linked from public.profiles where user_id = caller for share;
  if not found then raise exception 'alert_sign_in_required' using errcode = '42501'; end if;
  insert into public.alert_settings (user_id, channel) values (caller, p_channel) on conflict do nothing;
  select * into existing from public.alert_settings where user_id = caller and channel = p_channel for update;
  changed_at := clock_timestamp();

  if p_enabled is null then
    update public.alert_settings
    set frequency = p_frequency, scope = p_scope, timezone = p_timezone, daily_hour = p_daily_hour,
        quiet_start = p_quiet_start, quiet_end = p_quiet_end,
        next_due_at = case when existing.status = 'active' and (p_frequency, p_timezone, p_daily_hour)
             is distinct from (existing.frequency, existing.timezone, existing.daily_hour)
          then public.alert_next_due(changed_at, p_frequency, p_timezone, p_daily_hour)
          else existing.next_due_at end,
        claim_kind = null, claim_through = null
    where user_id = caller and channel = p_channel;
    return public.get_alert_settings(caller);
  end if;

  if p_enabled and p_consent_revision is distinct from existing.consent_revision then
    raise exception 'alert_consent_changed' using errcode = '22023';
  end if;
  if p_enabled and p_channel = 'discord' and linked is null then
    raise exception 'alert_discord_not_linked' using errcode = '22023';
  elsif p_enabled and p_channel = 'phone' and not exists (
    select from public.alert_devices where user_id = caller
  ) then
    raise exception 'alert_no_devices' using errcode = '22023';
  end if;
  new_consent := p_enabled and existing.status not in ('active', 'pending');

  update public.alert_settings
  set status = case when not p_enabled then 'off'
                    when new_consent then case when p_channel = 'discord' then 'pending' else 'active' end
                    else existing.status end,
      paused_reason = null, paused_until = null,
      frequency = p_frequency, scope = p_scope, timezone = p_timezone, daily_hour = p_daily_hour,
      quiet_start = p_quiet_start, quiet_end = p_quiet_end,
      discord_user_id = case when p_enabled and p_channel = 'discord' then linked end,
      consent_revision = existing.consent_revision + (not p_enabled)::int,
      consented_at = case when new_consent then changed_at else existing.consented_at end,
      cursor_at = case when new_consent then changed_at else existing.cursor_at end,
      next_due_at = case when not p_enabled then null
        when p_channel = 'discord' and (new_consent or existing.status = 'pending') then changed_at
        when new_consent or (p_frequency, p_timezone, p_daily_hour)
             is distinct from (existing.frequency, existing.timezone, existing.daily_hour)
          then public.alert_next_due(changed_at, p_frequency, p_timezone, p_daily_hour)
        else existing.next_due_at end,
      tests_pending = case when p_enabled then existing.tests_pending else 0 end,
      worker = case when p_enabled and not new_consent then existing.worker end,
      lease_until = case when p_enabled and not new_consent then existing.lease_until end,
      claim_kind = null, claim_through = null
  where user_id = caller and channel = p_channel;
  if not p_enabled or new_consent then perform public.alert_cancel(caller, p_channel); end if;

  return public.get_alert_settings(caller);
end;
$$;

create function public.alert_check_push(p_endpoint text, p_p256dh text, p_auth text) returns bytea
language plpgsql immutable security definer set search_path = '' as $$
declare
  host text := lower(substring(p_endpoint from '(?i)^https://([^/?#]+)'));
begin
  if host is null or length(p_endpoint) > 2048 or p_endpoint ~ '[[:space:][:cntrl:]#]'
    or strpos(p_endpoint, chr(92)) > 0
    or (host not in ('fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com')
        and host !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+(push\.apple\.com|notify\.windows\.com)$')
  then raise exception 'alert_invalid_push_endpoint' using errcode = '22023'; end if;
  if p_p256dh is null or length(p_p256dh) not between 1 and 256
    or p_auth is null or length(p_auth) not between 1 and 128
  then raise exception 'alert_invalid_push_keys' using errcode = '22023'; end if;
  return sha256(convert_to(p_endpoint, 'UTF8'));
end;
$$;

create function public.add_alert_device(p_user uuid, p_endpoint text, p_p256dh text, p_auth text, p_label text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  caller uuid := public.alert_caller(p_user);
  fingerprint bytea := public.alert_check_push(p_endpoint, p_p256dh, p_auth);
  previous public.alert_devices;
  result uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('alert_device:' || encode(fingerprint, 'hex'), 0));
  perform 1 from public.profiles where user_id = caller for key share;
  if not found then raise exception 'alert_sign_in_required' using errcode = '42501'; end if;
  insert into public.alert_settings (user_id, channel) values (caller, 'phone') on conflict do nothing;
  select * into previous from public.alert_devices where endpoint_hash = fingerprint;
  -- Two accounts can share a browser. Its keys prove this is that browser and not a copied address.
  if previous.user_id <> caller and (previous.p256dh, previous.auth) is distinct from (p_p256dh, p_auth) then
    raise exception 'alert_device_conflict' using errcode = '22023';
  end if;
  perform 1 from public.alert_settings where channel = 'phone' and user_id in (caller, previous.user_id)
    order by user_id for update;

  if not exists (select from public.alert_devices where user_id = caller and endpoint_hash = fingerprint)
    and (select count(*) from public.alert_devices where user_id = caller) >= 5
  then raise exception 'alert_device_limit' using errcode = '22023'; end if;

  insert into public.alert_devices (user_id, endpoint, endpoint_hash, p256dh, auth, label)
  values (caller, p_endpoint, fingerprint, p_p256dh, p_auth, left(coalesce(nullif(btrim(p_label), ''), 'Phone'), 100))
  on conflict (endpoint_hash) do update
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label,
        created_at = case when alert_devices.user_id = excluded.user_id then alert_devices.created_at else now() end
  returning id into result;
  if previous.user_id <> caller then
    perform public.alert_cancel(previous.user_id, 'phone', result::text);
    if not exists (select from public.alert_devices where user_id = previous.user_id) then
      perform public.alert_pause_channel(previous.user_id, 'phone', 'no_devices');
    end if;
  end if;
  return result;
end;
$$;

-- The browser can rotate a phone's push address in the background. False means that phone was removed.
create function public.replace_alert_device(p_user uuid, p_old_hash text, p_endpoint text, p_p256dh text, p_auth text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  caller uuid := public.alert_caller(p_user);
  fingerprint bytea := public.alert_check_push(p_endpoint, p_p256dh, p_auth);
  old_id uuid;
  existing public.alert_devices;
begin
  perform pg_advisory_xact_lock(hashtextextended('alert_device:' || encode(fingerprint, 'hex'), 0));
  perform 1 from public.alert_settings where user_id = caller and channel = 'phone' for update;
  select id into old_id from public.alert_devices
    where user_id = caller and encode(endpoint_hash, 'hex') = p_old_hash for update;
  if not found then return false; end if;
  select * into existing from public.alert_devices where endpoint_hash = fingerprint for update;
  if existing.user_id <> caller then
    raise exception 'alert_device_conflict' using errcode = '22023';
  elsif existing.id <> old_id then
    -- An open page already registered the new address, so only the old one is left over.
    delete from public.alert_devices where id = old_id;
    perform public.alert_cancel(caller, 'phone', old_id::text);
    old_id := existing.id;
  end if;
  update public.alert_devices set endpoint = p_endpoint, endpoint_hash = fingerprint, p256dh = p_p256dh, auth = p_auth
    where id = old_id;
  return true;
end;
$$;

create function public.alert_remove_device(p_user uuid, p_id uuid, p_endpoint_hash bytea default null) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.alert_settings where user_id = p_user and channel = 'phone' for update;
  delete from public.alert_devices where user_id = p_user and id = p_id
    and (p_endpoint_hash is null or endpoint_hash = p_endpoint_hash);
  if found then
    perform public.alert_cancel(p_user, 'phone', p_id::text);
    if not exists (select from public.alert_devices where user_id = p_user) then
      perform public.alert_pause_channel(p_user, 'phone', 'no_devices');
    end if;
    return true;
  end if;
  return false;
end;
$$;

create function public.remove_alert_device(p_user uuid, p_id uuid, p_endpoint_hash text default null) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  caller uuid := public.alert_caller(p_user);
begin
  if p_endpoint_hash is not null and p_endpoint_hash !~ '^[0-9a-f]{64}$' then return false; end if;
  return public.alert_remove_device(caller, p_id, decode(p_endpoint_hash, 'hex'));
end;
$$;

create function public.request_alert_test(p_user uuid, p_channel text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  caller uuid := public.alert_caller(p_user);
  requests int;
  requested_at timestamptz := clock_timestamp();
begin
  if p_channel is null or p_channel not in ('discord', 'phone') then
    raise exception 'alert_invalid_channel' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('alert_test:' || caller::text, 0));
  select count(*) into requests from public.alert_settings s cross join lateral unnest(s.test_requests) t(at)
    where s.user_id = caller and t.at > requested_at - interval '1 hour';
  if requests >= 3 then raise exception 'alert_test_rate_limit' using errcode = '22023'; end if;
  update public.alert_settings s set tests_pending = tests_pending + 1,
    test_requests = array(select t from unnest(s.test_requests) t where t > requested_at - interval '1 hour')
      || requested_at
  where s.user_id = caller and s.channel = p_channel and s.status = 'active' and s.tests_pending < 3;
  if not found then raise exception 'alert_test_unavailable' using errcode = '22023'; end if;
end;
$$;

create function public.alert_discord_action(p_discord_user_id text, p_action text, p_interaction_id text) returns text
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

revoke execute on function public.alert_next_due(timestamptz, text, text, int),
  public.alert_is_quiet(timestamptz, text, int, int), public.alert_cancel(uuid, text, text),
  public.alert_pause_channel(uuid, text, text, timestamptz), public.alert_profile_changed(),
  public.alert_caller(uuid), public.alert_check_push(text, text, text),
  public.alert_remove_device(uuid, uuid, bytea), public.get_alert_settings(uuid),
  public.set_alert_channel(uuid, text, boolean, text, text, text, int, int, int, int),
  public.add_alert_device(uuid, text, text, text, text),
  public.replace_alert_device(uuid, text, text, text, text), public.remove_alert_device(uuid, uuid, text),
  public.request_alert_test(uuid, text), public.alert_discord_action(text, text, text)
  from public, anon, authenticated, service_role, alert_sender;
grant execute on function public.get_alert_settings(uuid),
  public.set_alert_channel(uuid, text, boolean, text, text, text, int, int, int, int),
  public.add_alert_device(uuid, text, text, text, text),
  public.replace_alert_device(uuid, text, text, text, text), public.remove_alert_device(uuid, uuid, text),
  public.request_alert_test(uuid, text) to authenticated;
grant execute on function public.alert_discord_action(text, text, text) to service_role;

create function public.alert_fingerprint(p_key text) returns bytea
language sql immutable strict security definer set search_path = '' as $$
  select substring(sha256(convert_to(p_key, 'UTF8')) for 16);
$$;

create function public.alert_job_keys(j public.jobs) returns bytea[]
language sql immutable strict security definer set search_path = '' as $$
  select array[
    public.alert_fingerprint('identity:' || j.identity),
    public.alert_fingerprint('role:' || jsonb_build_array(
      regexp_replace(lower(j.company), '[^a-z0-9]+', '', 'g'),
      regexp_replace(lower(j.title), '[^a-z0-9]+', '', 'g'),
      regexp_replace(lower(j.location), '[^a-z0-9]+', '', 'g'))::text),
    public.alert_fingerprint('id:' || j.id)
  ];
$$;

-- Keep company and role dismissals compatible with the site's listing helpers.
create function public.alert_company_key(p_name text) returns text
language sql immutable security definer set search_path = '' as $$
  select case key
    when 'palantir technologies' then 'palantir'
    when 'marvell technology' then 'marvell'
    when 'anduril industries' then 'anduril'
    when 'rocket lab usa' then 'rocket lab'
    when 'astranis space technologies' then 'astranis'
    when 'tower research capital' then 'tower research'
    when 'susquehanna international group' then 'susquehanna'
    when 'samsung research america (sra)' then 'samsung research america'
    else key end
  from (select regexp_replace(lower(btrim(p_name)),
    '(?<!&),?[[:space:]]+(inc|llc|l[.]l[.]c|corp|corporation|co|company|ltd|incorporated)[.]?$', '') as key) names;
$$;

create function public.alert_dismissal_key(p_company text, p_title text) returns text
language sql immutable security definer set search_path = '' as $$
  select left(translate(encode(sha256(convert_to(
    array_to_json(array[public.alert_company_key(p_company), normalized])::text, 'UTF8'
  )), 'base64'), '+/', '-_'), 16)
  from (select coalesce(string_agg(case part
      when 'engineering' then 'engineer' when 'jr' then 'junior' when 'sr' then 'senior' else part end,
      ' ' order by position), '') as normalized
    from regexp_split_to_table(btrim(regexp_replace(
      lower(regexp_replace(p_title, '[[:space:]]+Job Details / .*$', '', 'i')),
      '[[:punct:]]+', ' ', 'g')), '[[:space:]]+') with ordinality words(part, position)) title;
$$;

create function public.alert_allowed(p_allowlist text[], p_user uuid, p_discord_id text) returns boolean
language sql immutable security definer set search_path = '' as $$
  select p_allowlist is null or p_user::text = any(p_allowlist)
    or coalesce(p_discord_id = any(p_allowlist), false);
$$;

create function public.alert_tick_begin(p_worker uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  tick_at timestamptz := clock_timestamp();
  cutoff date := (tick_at at time zone 'UTC')::date - 35;
begin
  -- Take setting locks first throughout the sender. Only one worker can own a channel.
  update public.alert_settings
  set worker = null, lease_until = null, claim_kind = null, claim_through = null
  where (user_id, channel) in (
    select user_id, channel from public.alert_settings where lease_until <= tick_at
    order by lease_until limit 1000 for update skip locked
  );

  update public.alert_settings s
  set status = 'active', paused_reason = null, paused_until = null,
      consented_at = s.paused_until, cursor_at = s.paused_until,
      next_due_at = public.alert_next_due(s.paused_until, s.frequency, s.timezone, s.daily_hour)
  where (s.user_id, s.channel) in (
    select muted.user_id, muted.channel from public.alert_settings muted join public.profiles p using (user_id)
    where muted.status = 'paused' and muted.paused_reason = 'user' and muted.paused_until <= tick_at
      and (muted.channel <> 'discord' or
           (muted.discord_user_id is not null and muted.discord_user_id = p.discord_user_id))
    order by muted.paused_until limit 1000 for update of muted skip locked
  );

  -- An interrupted confirmation is uncertain too. Pause it instead of creating a replacement.
  with expired as materialized (
    select d.id, b.user_id, b.channel, b.kind, b.consented_at
    from public.alert_deliveries d join public.alert_batches b on b.id = d.batch_id
    where d.state = 'sending' and d.send_started_at <= tick_at - interval '90 seconds'
    order by d.send_started_at limit 500
  ), settings_locked as materialized (
    select s.user_id, s.channel from public.alert_settings s
    where (s.user_id, s.channel) in (select e.user_id, e.channel from expired e)
    order by s.user_id, s.channel for update skip locked
  ), marked as (
    update public.alert_deliveries d set state = 'unknown', worker = null, payload = null, send_endpoint_hash = null
    from expired e join settings_locked l using (user_id, channel)
    where d.id = e.id and d.state = 'sending' and d.send_started_at <= tick_at - interval '90 seconds'
    returning e.user_id, e.channel, e.kind, e.consented_at
  )
  update public.alert_settings s set status = 'paused', paused_reason = 'admin', consent_revision = consent_revision + 1,
    worker = null, lease_until = null, claim_through = null, claim_kind = null
  from marked m where (s.user_id, s.channel) = (m.user_id, m.channel) and m.kind = 'confirm'
    and s.status = 'pending' and s.consented_at = m.consented_at;

  delete from public.alert_ledger where (user_id, channel, block) in (
    select user_id, channel, block from public.alert_ledger where touched_on < cutoff
    order by touched_on limit 500 for update skip locked
  );
  delete from public.alert_ledger_keys where fingerprint in (
    select fingerprint from public.alert_ledger_keys where touched_on < cutoff
    order by touched_on limit 500 for update skip locked
  );
  delete from public.alert_discord_interactions where id in (
    select id from public.alert_discord_interactions where created_at < tick_at - interval '2 days'
    order by created_at limit 500 for update skip locked
  );
  delete from public.alert_batches b where b.id in (
    select old.id from public.alert_batches old
    where old.created_at < tick_at - interval '2 days'
      and not exists (select from public.alert_deliveries d where d.batch_id = old.id and d.state = 'sending')
    order by old.created_at limit 500 for update skip locked
  );
  return (select jsonb_build_object('sendsEnabled', sends_enabled, 'maxSends', max_sends, 'allowlist', allowlist)
          from public.alert_control where id);
end;
$$;

create function public.alert_claim(p_worker uuid, p_limit int) returns jsonb
language plpgsql security definer set search_path = '' set timezone = 'UTC' as $$
declare
  tick_at timestamptz := statement_timestamp();
  ctl public.alert_control;
  claimed jsonb;
begin
  select * into ctl from public.alert_control where id;
  if p_worker is null or coalesce(p_limit, 0) <= 0 or not ctl.sends_enabled then
    return '{"jobs":[],"claims":[],"due":0}'::jsonb;
  end if;

  -- BEGIN CLAIM QUERY (also exercised by the benchmark's nested EXPLAIN)
  with due as materialized (
    select s.*, case when s.status = 'pending' then 'confirm'
                     when s.tests_pending > 0 then 'test' else 'jobs' end as kind
    from public.alert_settings s join public.profiles p using (user_id)
    where s.status in ('active', 'pending') and (s.lease_until is null or s.lease_until <= tick_at)
      and s.consented_at is not null and public.alert_allowed(ctl.allowlist, s.user_id, p.discord_user_id)
      and (s.tests_pending > 0 or s.next_due_at <= tick_at)
      and (s.channel <> 'discord' or (p.discord_user_id is not null and p.discord_user_id = s.discord_user_id))
      and (s.channel <> 'phone' or exists (select from public.alert_devices d where d.user_id = s.user_id))
      and (s.status = 'pending' or s.tests_pending > 0
           or not public.alert_is_quiet(tick_at, s.timezone, s.quiet_start, s.quiet_end))
      and not exists (
        select 1 from public.alert_batches b join public.alert_deliveries d on d.batch_id = b.id
        where (b.user_id, b.channel, b.consented_at) = (s.user_id, s.channel, s.consented_at)
          and d.state in ('queued', 'sending')
      )
    order by case when s.tests_pending > 0 then least(s.next_due_at, s.test_requests[1])
                  else s.next_due_at end, s.user_id, s.channel
    limit least(p_limit, ctl.max_sends, 1000)
    for update of s skip locked
  ), viewers as materialized (
    select d.*, p.roles, p.locations, p.terms, p.exclude_roles, p.categories, p.keep_unknown_terms,
           p.only_top_companies or d.scope = 'top' as top_only,
           cardinality(p.roles) + cardinality(p.locations) + cardinality(p.terms) + cardinality(p.categories) = 0
             as no_filters,
           array(select public.alert_company_key(t.company) from public.user_top_companies t where t.user_id = d.user_id) as top_names,
           greatest(d.consented_at, d.cursor_at - interval '1 hour') as since
    from due d join public.user_preferences p using (user_id)
  ), recent as materialized (
    select j.id, j.identity, j.company, j.title, j.location, j.terms, j.category,
           posting.first_seen, j.url, posting.keys,
           case when cardinality(f.member_identities) > 1 then f.id end as feed_group,
           public.alert_company_key(j.company) as company_key, f.member_identities,
           array[j.identity, public.alert_dismissal_key(j.company, j.title)]
             || coalesce(f.member_identities, '{}'::text[])
             || array(select public.alert_dismissal_key(label->>'company', label->>'title')
                      from jsonb_array_elements(coalesce(f.member_role_labels, '[]'::jsonb)) label) as dismissal_keys
    from public.jobs j
    left join lateral (
      select snapshot.id, snapshot.member_identities, snapshot.member_role_labels
      from public.feed_jobs_snapshot snapshot
      where snapshot.member_identities @> array[j.identity]
      order by snapshot.id limit 1
    ) f on true
    join lateral (
      select min(copy.first_seen) as first_seen, array_agg(k.fingerprint) as keys
      from public.jobs copy cross join lateral unnest(public.alert_job_keys(copy)) k(fingerprint)
      where copy.identity = any(coalesce(f.member_identities, array[j.identity]))
    ) posting on posting.first_seen > (select min(v.since) from viewers v where v.kind = 'jobs')
    where j.first_seen > (select min(v.since) from viewers v where v.kind = 'jobs')
      and j.first_seen <= tick_at and j.closed_at is null and not j.alert_suppressed
  ), book as materialized (
    select r.*, array(select k.key_number from public.alert_ledger_keys k
                     where k.fingerprint = any(r.keys)
                       and k.touched_on >= (tick_at at time zone 'UTC')::date - 35) as key_numbers
    from recent r
  ), tracked as materialized (
    select v.user_id, j.identity, public.alert_job_keys(j) as keys
    from (select distinct user_id from viewers where kind = 'jobs') v
    join public.user_jobs u using (user_id) join public.jobs j on j.id = u.job_id
  ), eligible as (
    -- The matcher needs every eligible copy. It chooses one matching representative per posting.
    select v.user_id, v.channel, j.id, j.first_seen, j.company_key = any(v.top_names) as top
    from viewers v join book j on v.kind = 'jobs' and j.first_seen > v.since
    where (not (v.top_only or v.no_filters) or (j.company_key = any(v.top_names) and v.top_only))
      and not exists (
        select from public.recommendation_dismissals d where d.user_id = v.user_id and d.identity = any(j.dismissal_keys)
      )
      and not exists (select from tracked t where t.user_id = v.user_id
          and (t.keys && j.keys or t.identity = any(j.member_identities)))
      and not exists (
        select from unnest(j.key_numbers) n(key_number)
        join public.alert_ledger l on l.user_id = v.user_id and l.channel = v.channel
          and l.block = n.key_number / 2048
        where l.touched_on >= (tick_at at time zone 'UTC')::date - 35
          and get_bit(l.bits, (n.key_number % 2048)::int) = 1
      )
  ), selected as materialized (
    -- Number the jobs here, in the order "shared" lists them. Joining the two lists instead
    -- compares every match with every job, which took 13 seconds at peak.
    select user_id, channel, id, first_seen, top,
           dense_rank() over (order by first_seen desc, id) - 1 as job_index
    from eligible
  ), shared as materialized (
    select r.*, row_number() over (order by r.first_seen desc, r.id) - 1 as job_index,
           dense_rank() over (order by r.feed_group) as group_index
    from recent r where exists (select from selected j where j.id = r.id)
  ), candidate_lists as materialized (
    select j.user_id, j.channel,
           jsonb_agg(jsonb_build_object('job', j.job_index, 'top', j.top) order by j.job_index) as candidates
    from selected j group by j.user_id, j.channel
  ), leased as (
    update public.alert_settings s
    set worker = case when v.kind <> 'jobs' or c.candidates is not null then p_worker end,
        lease_until = case when v.kind <> 'jobs' or c.candidates is not null then tick_at + interval '120 seconds' end,
        claim_kind = case when v.kind <> 'jobs' or c.candidates is not null then v.kind end,
        claim_through = case when v.kind <> 'jobs' or c.candidates is not null then tick_at end,
        cursor_at = case when v.kind = 'jobs' and c.candidates is null then greatest(v.cursor_at, tick_at)
                         else v.cursor_at end,
        next_due_at = case when v.kind = 'jobs' and c.candidates is null
          then greatest(public.alert_next_due(tick_at, v.frequency, v.timezone, v.daily_hour),
                        tick_at + interval '5 minutes') else v.next_due_at end
    from viewers v left join candidate_lists c using (user_id, channel)
    where (s.user_id, s.channel) = (v.user_id, v.channel)
    returning v.*, c.candidates
  )
  select jsonb_build_object(
    'jobs', coalesce((select jsonb_agg(jsonb_build_object(
      'identity', identity, 'company', company, 'title', title, 'location', location, 'terms', terms,
      'category', category, 'firstSeen', first_seen, 'url', url
    ) || case when feed_group is null then '{}'::jsonb else jsonb_build_object('group', group_index) end
    order by job_index) from shared), '[]'::jsonb),
    'claims', coalesce((select jsonb_agg(jsonb_build_object(
      'userId', l.user_id, 'channel', l.channel, 'kind', l.kind, 'discordUserId', l.discord_user_id,
      'devices',
        case when l.channel = 'phone' then coalesce((
          select jsonb_agg(jsonb_build_object('id', d.id, 'endpoint', d.endpoint, 'p256dh', d.p256dh, 'auth', d.auth)
                           order by d.id) from public.alert_devices d where d.user_id = l.user_id
        ), '[]'::jsonb) else '[]'::jsonb end,
      'prefs', jsonb_build_object('roles', l.roles, 'locations', l.locations, 'terms', l.terms,
        'excludeRoles', l.exclude_roles, 'categories', l.categories, 'keepUnknownTerms', l.keep_unknown_terms),
      'through', tick_at, 'candidates', coalesce(l.candidates, '[]'::jsonb)
    ) order by l.next_due_at, l.user_id, l.channel)
    from leased l where l.kind <> 'jobs' or l.candidates is not null), '[]'::jsonb),
    -- Everyone looked at, including people with nothing new, so the sender knows whether to ask again.
    'due', (select count(*) from due)
  )
  into claimed;
  return claimed;
end;
$$;

create function public.alert_create_batch(p_worker uuid, p_user uuid, p_channel text, p_kind text,
  p_identities text[], p_through timestamptz, p_deliveries jsonb) returns jsonb
language plpgsql security definer set search_path = ''
  -- The plan Postgres reuses after five calls assumes ten jobs, and took seconds for a 1,500-job digest.
  set plan_cache_mode = force_custom_plan as $$
declare
  s public.alert_settings;
  ctl public.alert_control;
  linked text;
  at_time timestamptz;
  next_run timestamptz;
  today date;
  batch bigint;
  prepared jsonb;
  fingerprints bytea[];
  requested int;
  available int;
begin
  select * into s from public.alert_settings where user_id = p_user and channel = p_channel for update;
  at_time := clock_timestamp();
  -- Longer than one sender run, so nobody is looked at twice in it.
  next_run := at_time + interval '5 minutes';
  today := (at_time at time zone 'UTC')::date;
  if not found or p_worker is null or s.worker is distinct from p_worker or s.lease_until <= at_time
    or s.claim_kind is distinct from p_kind or s.claim_through is distinct from p_through
    or p_kind is null or p_kind not in ('jobs', 'confirm', 'test')
    or s.status <> (case when p_kind = 'confirm' then 'pending' else 'active' end)
  then return '[]'::jsonb; end if;

  select * into ctl from public.alert_control where id;
  select discord_user_id into linked from public.profiles where user_id = p_user;
  if not ctl.sends_enabled or not public.alert_allowed(ctl.allowlist, p_user, linked)
    or (p_channel = 'discord' and (linked is null or linked is distinct from s.discord_user_id))
  then return '[]'::jsonb; end if;

  if p_kind = 'jobs' and coalesce(cardinality(p_identities), 0) = 0 then
    update public.alert_settings set worker = null, lease_until = null, claim_kind = null, claim_through = null,
      cursor_at = greatest(cursor_at, p_through),
      next_due_at = greatest(public.alert_next_due(at_time, s.frequency, s.timezone, s.daily_hour), next_run)
    where user_id = p_user and channel = p_channel;
    return '[]'::jsonb;
  end if;

  if jsonb_typeof(p_deliveries) is distinct from 'array' then
    raise exception 'alert_invalid_deliveries' using errcode = '22023';
  end if;
  if jsonb_array_length(p_deliveries) not between 1 and 5 or octet_length(p_deliveries::text) > 65536
    or exists (
      select from jsonb_array_elements(p_deliveries) item
      where item->>'target' is null or jsonb_typeof(item->'payload') is distinct from 'object'
    )
  then raise exception 'alert_invalid_deliveries' using errcode = '22023'; end if;

  if p_channel = 'discord' and (jsonb_array_length(p_deliveries) <> 1
    or p_deliveries->0->>'target' is distinct from 'discord') then
    raise exception 'alert_invalid_deliveries' using errcode = '22023';
  end if;
  -- A device can have been removed or moved after claim. Keep only targets this account still owns.
  if p_channel = 'phone' then
    select coalesce(jsonb_agg(item), '[]'::jsonb) into p_deliveries
    from jsonb_array_elements(p_deliveries) item join public.alert_devices d
      on d.id::text = item->>'target' and d.user_id = p_user;
    if p_deliveries = '[]'::jsonb then return '[]'::jsonb; end if;
  end if;

  if p_kind = 'jobs' then
    with picked as materialized (
      select distinct j.identity from public.jobs j
      where j.identity = any(p_identities) and j.closed_at is null and not j.alert_suppressed
        and j.first_seen > greatest(s.consented_at, s.cursor_at - interval '1 hour')
        and j.first_seen <= p_through
    ), grouped as materialized (
      -- Only jobs with several copies need their group. One pass over those keeps a 1,500-job digest fast;
      -- a lookup per job, or an array overlap with every job, took several times longer.
      select distinct on (p.identity) p.identity, f.id, f.member_identities
      from public.feed_jobs_snapshot f cross join lateral unnest(f.member_identities) member(identity)
      join picked p on p.identity = member.identity
      where cardinality(f.member_identities) > 1
      order by p.identity, f.id
    ), members as materialized (
      select p.identity, coalesce(f.id, 'identity:' || p.identity) as group_id, member.identity as member_identity
      from picked p left join grouped f on f.identity = p.identity
      cross join lateral unnest(coalesce(f.member_identities, array[p.identity])) member(identity)
    ), posting as materialized (
      select m.identity, m.group_id, array_agg(k.fingerprint) as keys
      from members m join public.jobs copy on copy.identity = m.member_identity
      cross join lateral unnest(public.alert_job_keys(copy)) k(fingerprint)
      group by m.identity, m.group_id
      having min(copy.first_seen) > greatest(s.consented_at, s.cursor_at - interval '1 hour')
    ), matched as materialized (
      select j.group_id, j.keys from posting j
      where not exists (
        select from public.alert_ledger_keys k
        join public.alert_ledger l on l.user_id = p_user and l.channel = p_channel
          and l.block = k.key_number / 2048
        where k.fingerprint = any(j.keys) and k.touched_on >= today - 35 and l.touched_on >= today - 35
          and get_bit(l.bits, (k.key_number % 2048)::int) = 1
      )
    )
    select (select count(distinct group_id) from matched), array(
      select distinct k from matched m cross join lateral unnest(m.keys) k
    ) into available, fingerprints;
    select count(distinct k) into requested from unnest(p_identities) k;
    -- A job may have changed while the sender formatted it. Re-evaluate on
    -- another tick rather than send a stale digest or advance beyond healthy jobs.
    if available <> requested or available = 0 then
      update public.alert_settings set worker = null, lease_until = null, claim_kind = null, claim_through = null,
        next_due_at = next_run
      where user_id = p_user and channel = p_channel;
      return '[]'::jsonb;
    end if;

    insert into public.alert_ledger_keys (fingerprint, touched_on)
    select f.key, today from unnest(fingerprints) f(key)
    left join public.alert_ledger_keys k on k.fingerprint = f.key
    where k.fingerprint is null or k.touched_on < today
    order by f.key
    on conflict (fingerprint) do update set touched_on = excluded.touched_on
    where alert_ledger_keys.touched_on < excluded.touched_on;

    insert into public.alert_ledger (user_id, channel, block, bits, touched_on)
    select p_user, p_channel, key_number / 2048,
           bit_or(set_bit(B'0'::bit(2048), (key_number % 2048)::int, 1)), today
    from public.alert_ledger_keys where fingerprint = any(fingerprints)
    group by key_number / 2048
    on conflict (user_id, channel, block) do update
    set bits = case when alert_ledger.touched_on < excluded.touched_on - 35 then excluded.bits
                    else alert_ledger.bits | excluded.bits end,
        touched_on = excluded.touched_on;
  end if;

  insert into public.alert_batches (user_id, channel, kind, consented_at)
    values (p_user, p_channel, p_kind, s.consented_at) returning id into batch;
  with written as (
    insert into public.alert_deliveries (batch_id, target, payload, nonce, worker)
    select batch, item->>'target', item->'payload', left(replace(gen_random_uuid()::text, '-', ''), 24), p_worker
    from jsonb_array_elements(p_deliveries) item
    returning id, target, nonce
  ) select jsonb_agg(jsonb_build_object('deliveryId', id, 'target', target, 'nonce', nonce) order by id)
    into prepared from written;

  update public.alert_settings set claim_kind = null, claim_through = null,
    tests_pending = case when p_kind = 'test' then greatest(0, tests_pending - 1) else tests_pending end,
    cursor_at = case when p_kind = 'jobs' then greatest(cursor_at, p_through) else cursor_at end,
    next_due_at = case when p_kind = 'jobs'
      then greatest(public.alert_next_due(at_time, s.frequency, s.timezone, s.daily_hour), next_run) else next_due_at end
  where user_id = p_user and channel = p_channel;
  return prepared;
end;
$$;

create function public.alert_begin_send(p_worker uuid, p_delivery bigint, p_check_only boolean default false,
  p_endpoint text default null) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  s public.alert_settings;
  b public.alert_batches;
  ctl public.alert_control;
  linked text;
  at_time timestamptz;
  claimed bigint;
  send_hash bytea := sha256(convert_to(p_endpoint, 'UTF8'));
begin
  select batch.* into b from public.alert_deliveries d join public.alert_batches batch on batch.id = d.batch_id
    where d.id = p_delivery;
  if not found or p_worker is null then return false; end if;
  select * into s from public.alert_settings where user_id = b.user_id and channel = b.channel for update;
  at_time := clock_timestamp();
  if not found or s.worker is distinct from p_worker or s.lease_until <= at_time
    or s.consented_at is distinct from b.consented_at
    or s.status <> (case when b.kind = 'confirm' then 'pending' else 'active' end)
    or (b.kind = 'jobs' and public.alert_is_quiet(at_time, s.timezone, s.quiet_start, s.quiet_end))
  then return false; end if;
  select * into ctl from public.alert_control where id;
  select discord_user_id into linked from public.profiles where user_id = b.user_id;
  if not ctl.sends_enabled or not public.alert_allowed(ctl.allowlist, b.user_id, linked)
    or (b.channel = 'discord' and (linked is null or linked is distinct from s.discord_user_id))
  then return false; end if;

  -- Opening a Discord DM sends nothing, so it must not mark the message as sending.
  if p_check_only then
    return b.channel = 'discord' and exists (select from public.alert_deliveries d
      where d.id = p_delivery and d.worker = p_worker and d.state = 'queued' and d.due_at <= at_time);
  end if;

  -- Same-nonce retries may repeat the gate inside the current lease. Keep the original start time so they cannot extend that window.
  update public.alert_deliveries d set state = 'sending', send_endpoint_hash = send_hash,
    send_started_at = case when d.state = 'queued' then at_time else d.send_started_at end,
    attempts = case when d.state = 'queued' then d.attempts + 1 else d.attempts end
  where d.id = p_delivery and d.worker = p_worker and d.due_at <= at_time
    and (d.state = 'queued' or
         (d.state = 'sending' and b.channel = 'discord' and d.send_started_at > at_time - interval '90 seconds'))
    and (b.channel <> 'phone' or exists (
      select from public.alert_devices x where x.id::text = d.target and x.user_id = b.user_id and x.endpoint_hash = send_hash
    ))
  returning d.id into claimed;
  return claimed is not null;
end;
$$;

create function public.alert_finish(p_worker uuid, p_delivery bigint, p_outcome text, p_detail jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  s public.alert_settings;
  b public.alert_batches;
  d public.alert_deliveries;
  at_time timestamptz := clock_timestamp();
  delay_seconds int := 60;
  next_state text;
  same_consent boolean;
  open_failed boolean := p_detail->'openFailed' = 'true'::jsonb;
  current_address boolean;
begin
  select batch.* into b from public.alert_deliveries x join public.alert_batches batch on batch.id = x.batch_id
    where x.id = p_delivery;
  if not found or p_worker is null then return; end if;
  select * into s from public.alert_settings where user_id = b.user_id and channel = b.channel for update;
  if not found then return; end if;
  -- A failed DM open can settle a queued delivery only while its lease is still valid.
  select * into d from public.alert_deliveries
  where id = p_delivery and worker = p_worker and (
    (state = 'sending' and open_failed is not true) or
    (state = 'queued' and open_failed and b.channel = 'discord' and s.worker = p_worker
      and s.lease_until > clock_timestamp() and due_at <= at_time
      and p_outcome in ('retry', 'failed', 'user_blocked', 'not_in_server', 'channel_gone'))
  ) for update;
  if not found then return; end if;
  if p_outcome is null or p_outcome not in ('sent', 'retry', 'unknown', 'failed', 'user_blocked',
                                            'not_in_server', 'channel_gone', 'device_gone')
  then raise exception 'alert_invalid_outcome' using errcode = '22023'; end if;

  same_consent := s.consented_at is not distinct from b.consented_at
    and s.status = case when b.kind = 'confirm' then 'pending' else 'active' end;
  if d.state = 'queued' then d.attempts := d.attempts + 1; end if;
  current_address := b.channel <> 'phone' or exists (
    select from public.alert_devices x where x.id::text = d.target and x.user_id = b.user_id
      and x.endpoint_hash = d.send_endpoint_hash
  );
  next_state := case
    when p_outcome in ('sent', 'unknown') then p_outcome
    when not current_address and p_outcome in ('retry', 'device_gone') then 'cancelled'
    when same_consent and d.attempts < 5 and p_outcome in ('retry', 'channel_gone') then 'queued'
    else 'failed' end;
  if p_detail->>'retryAfterSeconds' ~ '^[0-9]{1,7}(\.[0-9]{1,9})?$' then
    delay_seconds := greatest(1, least(21600, ceil((p_detail->>'retryAfterSeconds')::numeric)::int));
  end if;
  update public.alert_deliveries
  set state = next_state, worker = null, attempts = d.attempts,
      send_endpoint_hash = null,
      payload = case when next_state = 'queued' then d.payload end,
      due_at = case when next_state = 'queued' then at_time + make_interval(secs => delay_seconds) else d.due_at end,
      send_started_at = case when next_state = 'queued' then null else d.send_started_at end
  where id = p_delivery;

  if same_consent then
    if p_outcome in ('user_blocked', 'not_in_server') then
      perform public.alert_pause_channel(b.user_id, b.channel,
        case when p_outcome = 'user_blocked' then 'dm_blocked' else 'not_in_server' end);
    elsif p_outcome = 'device_gone' and b.channel = 'phone' and current_address then
      perform public.alert_remove_device(b.user_id, d.target::uuid, d.send_endpoint_hash);
    elsif b.kind = 'confirm' and p_outcome = 'sent' then
      update public.alert_settings set status = 'active',
        next_due_at = public.alert_next_due(at_time, s.frequency, s.timezone, s.daily_hour)
      where user_id = b.user_id and channel = b.channel;
    elsif b.kind = 'confirm' and next_state <> 'queued' then
      perform public.alert_pause_channel(b.user_id, b.channel, 'admin');
    end if;
    if b.kind = 'jobs' and p_outcome = 'sent' then
      -- A retry can land after the next slot has passed. Skip that slot so two digests don't arrive together.
      update public.alert_settings set
        next_due_at = greatest(next_due_at, public.alert_next_due(at_time, frequency, timezone, daily_hour))
      where user_id = b.user_id and channel = b.channel;
    end if;
  end if;

  if not exists (select from public.alert_deliveries x
                 where x.batch_id = b.id and x.worker = p_worker and x.state in ('queued', 'sending')) then
    update public.alert_settings set worker = null, lease_until = null
    where user_id = b.user_id and channel = b.channel and worker = p_worker;
  end if;
end;
$$;

create function public.alert_retries(p_worker uuid, p_limit int) returns jsonb
language plpgsql security definer set search_path = '' set timezone = 'UTC' as $$
declare
  tick_at timestamptz := statement_timestamp();
  ctl public.alert_control;
  reserved_deliveries jsonb;
begin
  select * into ctl from public.alert_control where id;
  if p_worker is null or coalesce(p_limit, 0) <= 0 or not ctl.sends_enabled then return '[]'::jsonb; end if;
  with ready as materialized (
    select s.user_id, s.channel, s.discord_user_id, earliest.due_at
    from public.alert_settings s join public.profiles p using (user_id)
    join lateral (
      select min(d.due_at) as due_at
      from public.alert_batches b join public.alert_deliveries d on d.batch_id = b.id
      where b.user_id = s.user_id and b.channel = s.channel and b.consented_at = s.consented_at
        and s.status = case when b.kind = 'confirm' then 'pending' else 'active' end
        and (b.kind <> 'jobs' or not public.alert_is_quiet(tick_at, s.timezone, s.quiet_start, s.quiet_end))
        and d.state = 'queued' and d.due_at <= tick_at
    ) earliest on earliest.due_at is not null
    where (s.lease_until is null or s.lease_until <= tick_at)
      and public.alert_allowed(ctl.allowlist, s.user_id, p.discord_user_id)
      and (s.channel <> 'discord' or (p.discord_user_id is not null and p.discord_user_id = s.discord_user_id))
    order by earliest.due_at, s.user_id, s.channel limit least(p_limit, ctl.max_sends, 1000)
    for update of s skip locked
  ), chosen as materialized (
    select d.id, b.user_id, b.channel, r.discord_user_id,
           case when x.id is not null then jsonb_build_object(
             'id', x.id, 'endpoint', x.endpoint, 'p256dh', x.p256dh, 'auth', x.auth) end as device
    from ready r join public.alert_settings s using (user_id, channel)
    join public.alert_batches b using (user_id, channel)
    join public.alert_deliveries d on d.batch_id = b.id
    left join public.alert_devices x on b.channel = 'phone' and x.user_id = b.user_id and x.id::text = d.target
    where b.consented_at = s.consented_at and s.status = case when b.kind = 'confirm' then 'pending' else 'active' end
      and (b.kind <> 'jobs' or not public.alert_is_quiet(tick_at, s.timezone, s.quiet_start, s.quiet_end))
      and d.state = 'queued' and d.due_at <= tick_at and (b.channel <> 'phone' or x.id is not null)
    order by d.due_at, d.id limit least(p_limit, ctl.max_sends, 1000)
  ), leased as (
    update public.alert_settings s set worker = p_worker, lease_until = tick_at + interval '120 seconds',
      claim_kind = null, claim_through = null
    where (s.user_id, s.channel) in (select c.user_id, c.channel from chosen c)
    returning s.user_id, s.channel
  ), reserved as (
    update public.alert_deliveries d set worker = p_worker
    from chosen c join leased l using (user_id, channel) where d.id = c.id
    returning d.id, d.target, d.nonce, d.payload, d.due_at, c.user_id, c.channel, c.discord_user_id, c.device
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'deliveryId', id, 'userId', user_id, 'channel', channel, 'target', target, 'payload', payload,
    'nonce', nonce, 'discordUserId', discord_user_id, 'device', device
  ) order by due_at, id), '[]'::jsonb)  into reserved_deliveries from reserved;
  return reserved_deliveries;
end;
$$;

create function public.alert_global_pause(p_worker uuid, p_reason text) returns void
language sql security definer set search_path = '' as $$
  update public.alert_control set sends_enabled = false,
    pause_reason = case when p_reason ~ '^[a-z_]{1,40}$' then p_reason else 'sender_pause' end
  where id and p_worker is not null;
$$;

create function public.alert_tick_end(p_worker uuid, p_summary jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_worker is null then return; end if;
  update public.alert_settings set worker = null, lease_until = null, claim_kind = null, claim_through = null
  where worker = p_worker;
  update public.alert_control set last_tick_at = clock_timestamp(), last_summary = (
    select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) from jsonb_each(
      case when jsonb_typeof(p_summary) = 'object' then p_summary else '{}'::jsonb end
    ) where key in ('claims', 'claimErrors', 'matched', 'blocked', 'sent', 'retry', 'unknown', 'failed', 'user_blocked',
                    'not_in_server', 'channel_gone', 'device_gone', 'disabled', 'error')
      and (jsonb_typeof(value) in ('number', 'boolean') or (key = 'error' and value = '"tick_failed"'::jsonb))
  ) where id;
end;
$$;

revoke execute on function public.alert_fingerprint(text), public.alert_job_keys(public.jobs),
  public.alert_company_key(text), public.alert_dismissal_key(text, text),
  public.alert_allowed(text[], uuid, text),
  public.alert_tick_begin(uuid), public.alert_claim(uuid, int),
  public.alert_create_batch(uuid, uuid, text, text, text[], timestamptz, jsonb),
  public.alert_begin_send(uuid, bigint, boolean, text), public.alert_finish(uuid, bigint, text, jsonb),
  public.alert_retries(uuid, int),
  public.alert_global_pause(uuid, text), public.alert_tick_end(uuid, jsonb)
  from public, anon, authenticated, service_role, alert_sender;
grant execute on function public.alert_tick_begin(uuid), public.alert_claim(uuid, int),
  public.alert_create_batch(uuid, uuid, text, text, text[], timestamptz, jsonb),
  public.alert_begin_send(uuid, bigint, boolean, text), public.alert_finish(uuid, bigint, text, jsonb),
  public.alert_retries(uuid, int),
  public.alert_global_pause(uuid, text), public.alert_tick_end(uuid, jsonb) to alert_sender;
