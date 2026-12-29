-- Build and index the replacement before switching public readers.
-- Keep feed_jobs in place for dependent views and preserve its grants.
-- Apply between pipeline runs; give up instead of queueing public reads behind a long lock.
set local lock_timeout = '5s';
create materialized view public.feed_jobs_snapshot_next as
with identity_terms as (
  select hashtext(j.identity) as identity_hash, j.identity, array_agg(distinct t.term order by t.term) as terms,
         array_agg(distinct regexp_replace(replace(lower(t.term), 'autumn', 'fall'), '[^a-z0-9]+', '', 'g'))
           filter (where lower(trim(t.term)) not in ('', 'n/a', 'na', 'none', 'unknown', 'tbd')) as term_keys
    from public.jobs j cross join lateral unnest(j.terms) t(term)
   group by hashtext(j.identity), j.identity
), identity_summary as (
  select hashtext(j.identity) as identity_hash, j.identity,
         (array_agg(j.id order by (j.closed_at is null) desc,
                    (j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters')) desc,
                    j.first_seen, j.id))[1] as preferred_id,
         bool_or(j.closed_at is null) as has_open,
         -- A moved Workday job closes one row and opens another. An open board row wins
         -- only if it was seen after the closed one, so an outdated link cannot revive a job.
         bool_or(j.closed_at is not null and
                 j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters'))
           and not coalesce(
             max(j.last_seen) filter (where j.closed_at is null and
                 j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters'))
             > max(j.last_seen) filter (where j.closed_at is not null and
                 j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters')), false) as has_closed_board,
         min(j.first_seen) as first_seen,
         max(j.last_seen) filter (where j.closed_at is null) as last_seen,
         coalesce(max(coalesce(j.closed_at, j.last_seen)) filter
                    (where j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters')),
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
          (j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters')) desc,
          j.first_seen, j.id;

create unique index feed_jobs_snapshot_next_id_idx on public.feed_jobs_snapshot_next (id);
create index feed_jobs_snapshot_next_last_seen_idx on public.feed_jobs_snapshot_next (last_seen desc, id);
create index feed_jobs_snapshot_next_first_seen_idx on public.feed_jobs_snapshot_next (first_seen desc, id);
create index feed_jobs_snapshot_next_members_idx on public.feed_jobs_snapshot_next using gin (member_identities);
revoke all on public.feed_jobs_snapshot_next from public, anon, authenticated;
grant select on public.feed_jobs_snapshot_next to anon, authenticated;

create or replace view public.feed_jobs with (security_invoker = true) as
select id, identity, company, title, location, url, terms, source, category, first_seen,
       last_seen, member_identities from public.feed_jobs_snapshot_next;
revoke all on public.feed_jobs from public, anon, authenticated;
grant select on public.feed_jobs to anon, authenticated;

-- The refresh and tracker functions still resolve the original snapshot name.
drop materialized view public.feed_jobs_snapshot;
alter materialized view public.feed_jobs_snapshot_next rename to feed_jobs_snapshot;
alter index public.feed_jobs_snapshot_next_id_idx rename to feed_jobs_snapshot_id_idx;
alter index public.feed_jobs_snapshot_next_last_seen_idx rename to feed_jobs_snapshot_last_seen_idx;
alter index public.feed_jobs_snapshot_next_first_seen_idx rename to feed_jobs_snapshot_first_seen_idx;
alter index public.feed_jobs_snapshot_next_members_idx rename to feed_jobs_snapshot_members_idx;
