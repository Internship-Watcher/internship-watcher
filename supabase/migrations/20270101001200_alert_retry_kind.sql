-- Tell the sender which retries are confirmations, so it can space out messages to new people.
-- The only change to this function is the added 'kind'. Its grants carry over.
create or replace function public.alert_retries(p_worker uuid, p_limit int) returns jsonb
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
    select d.id, b.user_id, b.channel, b.kind, r.discord_user_id,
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
    returning d.id, d.target, d.nonce, d.payload, d.due_at, c.user_id, c.channel, c.kind, c.discord_user_id, c.device
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'deliveryId', id, 'userId', user_id, 'channel', channel, 'kind', kind, 'target', target, 'payload', payload,
    'nonce', nonce, 'discordUserId', discord_user_id, 'device', device
  ) order by due_at, id), '[]'::jsonb)  into reserved_deliveries from reserved;
  return reserved_deliveries;
end;
$$;
