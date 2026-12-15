-- Match a shortlink only when both sides have a single possible partner.
-- Form exact identities and unambiguous shortlink groups before applying
-- visibility, so a closed direct-board copy hides its entire matched group.
create or replace view public.feed_jobs
  with (security_invoker = true)
as
-- Aggregate once per identity/group, not through per-output-row CTE scans.
-- Hash prekeys keep internal sorts/joins narrow; always retain the full identity
-- too, so hash collisions cannot combine jobs or change their displayed order.
-- Materialized summaries avoid planner-selected nested rescans of wide CTEs.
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
         min(j.first_seen) as first_seen
    from public.jobs j
   group by hashtext(j.identity), j.identity
), exact_jobs as materialized (
  select j.id, j.identity, j.company, j.title, j.location, j.url,
         coalesce(t.terms, '{}'::text[]) as terms,
         coalesce(t.term_keys, '{}'::text[]) as term_keys,
         j.source, j.category, j.closed_at,
         s.has_open, s.has_closed_board, s.first_seen
    from identity_summary s join public.jobs j on j.id = s.preferred_id
    left join identity_terms t on t.identity_hash = s.identity_hash and t.identity = s.identity
), normalized as (
  select e.identity,
         regexp_replace(lower(e.company), '[^a-z0-9]+', '', 'g') as company_key,
         regexp_replace(lower(e.title), '[^a-z0-9]+', '', 'g') as title_key,
         regexp_replace(lower(e.location), '[^a-z0-9]+', '', 'g') as location_key,
         e.term_keys,
         (e.source = 'vanshb03' and e.url ~* '^https?://go[.]vansh[.]nyc/') as shortlink
    from exact_jobs e
), candidates as (
  select v.identity as vansh_identity, b.identity as board_identity
    from normalized v join normalized b
      on v.shortlink and not b.shortlink
     and v.company_key <> '' and v.title_key <> '' and v.location_key <> ''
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
         n.first_seen,
         (n.source = 'vanshb03' and n.url ~* '^https?://go[.]vansh[.]nyc/') as shortlink,
         coalesce(m.board_identity, n.identity) as group_identity
    from exact_jobs n left join matches m on m.vansh_identity = n.identity
), group_summary as materialized (
  -- Only fuzzy-matched groups need another aggregate. Unmatched identities
  -- already have their complete terms, dates, and visibility in exact_jobs.
  select g.group_identity, bool_or(g.has_open) as has_open,
         bool_or(g.has_closed_board) as has_closed_board,
         min(g.first_seen) as first_seen,
         coalesce(array_agg(distinct t.term order by t.term)
                    filter (where t.position is not null), '{}'::text[]) as terms
    from grouped g join matches m on m.board_identity = g.group_identity
    left join lateral unnest(g.terms) with ordinality t(term, position) on true
   group by hashtext(g.group_identity), g.group_identity
)
select distinct on (j.group_identity)
       j.id, j.identity, j.company, j.title, j.location, j.url,
       coalesce(v.terms, j.terms) as terms, j.source, j.category,
       coalesce(v.first_seen, j.first_seen) as first_seen
  from grouped j left join group_summary v on v.group_identity = j.group_identity
 where coalesce(v.has_open, j.has_open)
   and not coalesce(v.has_closed_board, j.has_closed_board) and j.closed_at is null
 order by j.group_identity, j.shortlink,
          (j.source in ('greenhouse', 'lever', 'ashby', 'workday')) desc,
          j.first_seen, j.id;
