-- Apply after 20261214000500 and immediately before this code reaches main.
-- Confirm the production DATABASE_URL role can execute public.refresh_feed_snapshot().
-- Snapshot the existing grouping so public reads do not recompute it.
create materialized view public.feed_jobs_snapshot as
with identity_terms as (
  select hashtext(j.identity) as identity_hash, j.identity, array_agg(distinct t.term order by t.term) as terms,
         array_agg(distinct regexp_replace(replace(lower(t.term), 'autumn', 'fall'), '[^a-z0-9]+', '', 'g'))
           filter (where lower(trim(t.term)) not in ('', 'n/a', 'na', 'none', 'unknown', 'tbd')) as term_keys
    from public.jobs j cross join lateral unnest(j.terms) t(term)
   group by hashtext(j.identity), j.identity
), identity_summary as (
  select hashtext(j.identity) as identity_hash, j.identity,
         (array_agg(j.id order by (j.closed_at is null) desc,
                    (j.source in ('greenhouse', 'lever', 'ashby', 'workday')) desc,
                    j.first_seen, j.id))[1] as preferred_id,
         bool_or(j.closed_at is null) as has_open,
         bool_or(j.closed_at is not null and
                 j.source in ('greenhouse', 'lever', 'ashby', 'workday')) as has_closed_board,
         min(j.first_seen) as first_seen,
         max(j.last_seen) filter (where j.closed_at is null) as last_seen,
         coalesce(max(coalesce(j.closed_at, j.last_seen)) filter
                    (where j.source in ('greenhouse', 'lever', 'ashby', 'workday')),
                  max(coalesce(j.closed_at, j.last_seen))) as live_until
    from public.jobs j
   group by hashtext(j.identity), j.identity
), exact_jobs as materialized (
  select j.id, j.identity, j.company, j.title, j.location, j.url,
         coalesce(t.terms, '{}'::text[]) as terms,
         coalesce(t.term_keys, '{}'::text[]) as term_keys,
         j.source, j.category, j.closed_at,
         s.has_open, s.has_closed_board, s.first_seen, s.last_seen, s.live_until
    from identity_summary s join public.jobs j on j.id = s.preferred_id
    left join identity_terms t on t.identity_hash = s.identity_hash and t.identity = s.identity
), normalized as (
  select e.identity,
         regexp_replace(lower(e.company), '[^a-z0-9]+', '', 'g') as company_key,
         regexp_replace(lower(e.title), '[^a-z0-9]+', '', 'g') as title_key,
         regexp_replace(lower(e.location), '[^a-z0-9]+', '', 'g') as location_key,
         e.term_keys, e.first_seen, e.live_until,
         (e.source = 'vanshb03' and e.url ~* '^https?://go[.]vansh[.]nyc/') as shortlink
    from exact_jobs e
), match_window as (
  -- Matches config.json dedup_days; update the config regression test if this changes.
  select interval '30 days' as duration
), candidates as (
  select v.identity as vansh_identity, b.identity as board_identity
    from normalized v cross join match_window w join normalized b
      on v.shortlink and not b.shortlink
     and v.company_key <> '' and v.title_key <> '' and v.location_key <> ''
     and b.first_seen <= v.first_seen + w.duration
     and b.live_until >= v.first_seen - w.duration
     and v.company_key = b.company_key and v.title_key = b.title_key
     and v.location_key = b.location_key
     and (cardinality(v.term_keys) = 0 or cardinality(b.term_keys) = 0
          or v.term_keys && b.term_keys)
), matches as materialized (
  select vansh_identity, board_identity
    from (select c.*,
                 count(*) over (partition by vansh_identity) as vansh_count,
                 count(*) over (partition by board_identity) as board_count
            from candidates c) counted
   where vansh_count = 1 and board_count = 1
), grouped as (
  select n.id, n.identity, n.company, n.title, n.location, n.url, n.terms,
         n.source, n.category, n.closed_at, n.has_open, n.has_closed_board,
         n.first_seen, n.last_seen,
         (n.source = 'vanshb03' and n.url ~* '^https?://go[.]vansh[.]nyc/') as shortlink,
         coalesce(m.board_identity, n.identity) as group_identity
    from exact_jobs n left join matches m on m.vansh_identity = n.identity
), group_summary as materialized (
  -- Only fuzzy-matched groups need another aggregate. Unmatched identities
  -- already have their complete terms, dates, and visibility in exact_jobs.
  select g.group_identity, bool_or(g.has_open) as has_open,
         bool_or(g.has_closed_board) as has_closed_board,
         min(g.first_seen) as first_seen,
         max(g.last_seen) as last_seen,
         array_agg(distinct g.identity order by g.identity) as member_identities,
         coalesce(array_agg(distinct t.term order by t.term)
                    filter (where t.position is not null), '{}'::text[]) as terms
    from grouped g join matches m on m.board_identity = g.group_identity
    left join lateral unnest(g.terms) with ordinality t(term, position) on true
   group by hashtext(g.group_identity), g.group_identity
)
select distinct on (j.group_identity)
       j.id, j.identity, j.company, j.title, j.location, j.url,
       coalesce(v.terms, j.terms) as terms, j.source, j.category,
       coalesce(v.first_seen, j.first_seen) as first_seen,
       coalesce(v.last_seen, j.last_seen) as last_seen,
       coalesce(v.member_identities, array[j.identity]) as member_identities
  from grouped j left join group_summary v on v.group_identity = j.group_identity
 where coalesce(v.has_open, j.has_open)
   and not coalesce(v.has_closed_board, j.has_closed_board) and j.closed_at is null
 order by j.group_identity, j.shortlink,
          (j.source in ('greenhouse', 'lever', 'ashby', 'workday')) desc,
          j.first_seen, j.id;

create unique index feed_jobs_snapshot_id_idx on public.feed_jobs_snapshot (id);
create index feed_jobs_snapshot_last_seen_idx on public.feed_jobs_snapshot (last_seen desc, id);
create index feed_jobs_snapshot_first_seen_idx on public.feed_jobs_snapshot (first_seen desc, id);
create index feed_jobs_snapshot_members_idx on public.feed_jobs_snapshot using gin (member_identities);
revoke all on public.feed_jobs_snapshot from public, anon, authenticated;
grant select on public.feed_jobs_snapshot to anon, authenticated;

create or replace view public.feed_jobs with (security_invoker = true) as
select id, identity, company, title, location, url, terms, source, category, first_seen,
       last_seen, member_identities from public.feed_jobs_snapshot;
revoke all on public.feed_jobs from public, anon, authenticated;
grant select on public.feed_jobs to anon, authenticated;

create function public.refresh_feed_snapshot() returns void
language sql security definer set search_path = pg_catalog, public as $$
  refresh materialized view concurrently public.feed_jobs_snapshot;
$$;
revoke all on function public.refresh_feed_snapshot() from public, anon, authenticated;
grant execute on function public.refresh_feed_snapshot() to service_role;

create function public.save_job(p_job_id text, p_status text)
returns table (job_id text, updated_at timestamptz, status text)
language plpgsql security invoker set search_path = '' as $$
declare
  caller_id uuid := auth.uid();
  requested_identity text;
  group_identities text[];
begin
  if caller_id is null then
    raise exception 'Sign in to save a job' using errcode = '42501';
  end if;
  if p_status is null or p_status not in ('saved', 'applied') then
    raise exception 'Invalid tracker status' using errcode = '22023';
  end if;

  -- Serialize saves by this user even when the tabs submit different job IDs.
  perform pg_advisory_xact_lock(hashtextextended('save_job:' || caller_id::text, 0));
  select j.identity into requested_identity from public.jobs j where j.id = p_job_id;
  if not found then
    raise exception 'Job no longer exists' using errcode = '23503';
  end if;
  select f.member_identities into group_identities
    from public.feed_jobs_snapshot f where f.member_identities @> array[requested_identity];

  return query
    select u.job_id, u.updated_at, u.status::text
      from public.user_jobs u join public.jobs j on j.id = u.job_id
     where u.user_id = caller_id and j.identity = any(coalesce(group_identities, array[requested_identity]))
     order by u.saved_at, u.job_id
     limit 1;
  if found then
    return;
  end if;

  return query
    insert into public.user_jobs as u (user_id, job_id, status)
    values (caller_id, p_job_id, p_status::public.application_status)
    returning u.job_id, u.updated_at, u.status::text;
end;
$$;
revoke all on function public.save_job(text, text) from public, anon, authenticated, service_role;
grant execute on function public.save_job(text, text) to authenticated;

-- Keep owner analytics aligned with the public feed. Discovery volume still
-- uses the original first_seen date. CREATE OR REPLACE preserves the grants.
create or replace function public.product_metrics() returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.site_owners where user_id = auth.uid()) then raise exception 'forbidden'; end if;
  return jsonb_build_object(
    'open_jobs_by_source', coalesce((select jsonb_agg(jsonb_build_object('key', source, 'n', n) order by n desc, source) from (select source, count(*) as n from public.feed_jobs where last_seen >= now() - interval '45 days' group by source) j), '[]'::jsonb),
    'new_jobs_per_day', coalesce((select jsonb_agg(jsonb_build_object('t', day, 'n', n) order by day) from (select (first_seen at time zone 'UTC')::date as day, count(*) as n from public.jobs where first_seen >= now() - interval '30 days' group by 1) j), '[]'::jsonb),
    'signups', (select jsonb_build_object('total', count(*), 'last_7d', count(*) filter (where created_at >= now() - interval '7 days')) from public.profiles),
    'tracker', (select jsonb_build_object('saved', count(*) filter (where status = 'saved'), 'applied', count(*) filter (where status = 'applied')) from public.user_jobs),
    'active_watches', null
  );
end $$;
