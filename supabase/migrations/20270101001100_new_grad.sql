-- Build and index the replacement before switching public readers.
-- Keep feed_jobs in place for dependent views and preserve its grants.
-- Apply between pipeline runs; give up instead of queueing public reads behind a long lock.
set local lock_timeout = '5s';

alter table public.jobs add column kind text not null default 'internship'
  check (kind in ('internship', 'new_grad'));

create index jobs_open_source_idx on public.jobs (source, id) where closed_at is null;
create index jobs_unresolved_shortlink_idx on public.jobs
  (source, (case when closed_at is null then last_seen else first_seen end) desc, id)
  where url ~* '^https?://go[.]vansh[.]nyc/';

-- Joins compare kind with "is not distinct from" so the planner pairs jobs by identity. Pairing them by
-- kind first compares nearly every job with every other one, which took a minute at peak size.
create materialized view public.feed_jobs_snapshot_next as
with identity_terms as (
  select hashtext(j.identity) as identity_hash, j.kind, j.identity, array_agg(distinct t.term order by t.term) as terms,
         array_agg(distinct regexp_replace(replace(lower(t.term), 'autumn', 'fall'), '[^a-z0-9]+', '', 'g'))
           filter (where lower(trim(t.term)) not in ('', 'n/a', 'na', 'none', 'unknown', 'tbd')) as term_keys
    from public.jobs j cross join lateral unnest(j.terms) t(term)
   group by hashtext(j.identity), j.kind, j.identity
), identity_summary as (
  select hashtext(j.identity) as identity_hash, j.kind, j.identity,
         (array_agg(j.id order by (j.closed_at is null) desc,
                    (j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters', 'oracle')) desc,
                    j.first_seen, j.id))[1] as preferred_id,
         bool_or(j.closed_at is null) as has_open,
         -- A moved Workday job closes one row and opens another. An open board row wins
         -- only if it was seen after the closed one, so an outdated link cannot revive a job.
         bool_or(j.closed_at is not null and
                 j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters', 'oracle'))
           and not coalesce(
             max(j.last_seen) filter (where j.closed_at is null and
                 j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters', 'oracle'))
             > max(j.last_seen) filter (where j.closed_at is not null and
                 j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters', 'oracle')), false) as has_closed_board,
         min(j.first_seen) as first_seen,
         max(j.last_seen) filter (where j.closed_at is null) as last_seen,
         coalesce(max(coalesce(j.closed_at, j.last_seen)) filter
                    (where j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters', 'oracle')),
                  max(coalesce(j.closed_at, j.last_seen))) as live_until
    from public.jobs j
   group by hashtext(j.identity), j.kind, j.identity
), exact_jobs as materialized (
  select j.id, j.kind, j.identity, j.company, j.title, j.location, j.url,
         coalesce(t.terms, '{}'::text[]) as terms,
         coalesce(t.term_keys, '{}'::text[]) as term_keys,
         j.source, j.category, j.closed_at,
         s.has_open, s.has_closed_board, s.first_seen, s.last_seen, s.live_until
    from identity_summary s join public.jobs j on j.id = s.preferred_id
    left join identity_terms t on t.identity_hash = s.identity_hash and t.identity = s.identity and t.kind is not distinct from s.kind
), normalized as (
  select e.kind, e.identity,
         regexp_replace(lower(e.company), '[^a-z0-9]+', '', 'g') as company_key,
         regexp_replace(lower(e.title), '[^a-z0-9]+', '', 'g') as title_key,
         regexp_replace(lower(e.location), '[^a-z0-9]+', '', 'g') as location_key,
         e.term_keys, e.first_seen, e.live_until,
         (e.source in ('vanshb03', 'vanshb03_new_grad') and e.url ~* '^https?://go[.]vansh[.]nyc/') as shortlink
    from exact_jobs e
), match_window as (
  -- Matches config.json dedup_days; update the config regression test if this changes.
  select interval '30 days' as duration
), candidates as (
  select v.kind, v.identity as vansh_identity, b.identity as board_identity
    from normalized v cross join match_window w join normalized b
      on v.kind is not distinct from b.kind and v.shortlink and not b.shortlink
     and v.company_key <> '' and v.title_key <> '' and v.location_key <> ''
     and b.first_seen <= v.first_seen + w.duration
     and b.live_until >= v.first_seen - w.duration
     and v.company_key = b.company_key and v.title_key = b.title_key
     and v.location_key = b.location_key
     and (cardinality(v.term_keys) = 0 or cardinality(b.term_keys) = 0
          or v.term_keys && b.term_keys)
), matches as materialized (
  select kind, vansh_identity, board_identity
    from (select c.*,
                 count(*) over (partition by kind, vansh_identity) as vansh_count,
                 count(*) over (partition by kind, board_identity) as board_count
            from candidates c) counted
   where vansh_count = 1 and board_count = 1
), grouped as (
  select n.id, n.kind, n.identity, n.company, n.title, n.location, n.url, n.terms,
         n.source, n.category, n.closed_at, n.has_open, n.has_closed_board,
         n.first_seen, n.last_seen,
         (n.source in ('vanshb03', 'vanshb03_new_grad') and n.url ~* '^https?://go[.]vansh[.]nyc/') as shortlink,
         coalesce(m.board_identity, n.identity) as group_identity
    from exact_jobs n left join matches m on m.vansh_identity = n.identity and m.kind is not distinct from n.kind
), group_summary as materialized (
  -- Only fuzzy-matched groups need another aggregate. Unmatched identities
  -- already have their complete terms, dates, and visibility in exact_jobs.
  select g.kind, g.group_identity, bool_or(g.has_open) as has_open,
         bool_or(g.has_closed_board) as has_closed_board,
         min(g.first_seen) as first_seen,
         max(g.last_seen) as last_seen,
         array_agg(distinct g.identity order by g.identity) as member_identities,
         coalesce(array_agg(distinct t.term order by t.term)
                    filter (where t.position is not null), '{}'::text[]) as terms
    from grouped g join matches m on m.board_identity = g.group_identity and m.kind is not distinct from g.kind
    left join lateral unnest(g.terms) with ordinality t(term, position) on true
   group by hashtext(g.group_identity), g.kind, g.group_identity
),
vansh_groups as materialized (
  -- Select the same representative as before, retaining closed groups for Jobright matching.
  select distinct on (j.group_identity, j.kind)
         j.kind, j.group_identity, j.id, j.identity, j.company, j.title, j.location, j.url, j.source, j.category,
         coalesce(v.terms, j.terms) as terms, coalesce(v.first_seen, j.first_seen) as first_seen,
         coalesce(v.last_seen, j.last_seen) as last_seen,
         coalesce(v.member_identities, array[j.identity]) as member_identities,
         coalesce(v.has_open, j.has_open) and j.closed_at is null as has_open,
         coalesce(v.has_closed_board, j.has_closed_board) as has_closed_board,
         anchor.first_seen as anchor_first_seen, anchor.live_until, anchor.source = 'jobright' as is_jobright
    from grouped j join exact_jobs anchor on anchor.identity = j.group_identity and anchor.kind is not distinct from j.kind
    left join group_summary v on v.group_identity = j.group_identity and v.kind is not distinct from j.kind
   order by j.group_identity, j.kind, (j.closed_at is null) desc, j.shortlink,
            (j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters', 'oracle')) desc,
            j.first_seen, j.id
),
jobright_text as materialized (
  select j.kind, j.group_identity, j.is_jobright, j.has_open, j.has_closed_board,
         j.anchor_first_seen, j.live_until,
         trim(regexp_replace(
           trim(regexp_replace(lower(j.company), '[^[:alnum:]&]+', ' ', 'g')),
           '( (inc|incorporated|corp|corporation|llc|l l c|ltd|limited|co|company|llp|l l p|plc|gmbh|ag|p l c))+$', '')) as company_key,
         array(select word
                 -- Punctuation is the only difference between C, C++ and C#.
                 from regexp_split_to_table(replace(replace(lower(j.title), 'c++', 'cplusplus'), 'c#', 'csharp'),
                                            '[^[:alnum:]]+') as words(word)
                where word not in ('', 'intern', 'internship', 'internships')
                order by word) as title_key,
         array(select distinct replace(coalesce(m[1], m[4], m[5]), 'autumn', 'fall') || ' ' || coalesce(m[2], m[3], '')
                 from regexp_matches(lower(j.title || ';' || array_to_string(j.terms, ';')),
                        '\m(summer|fall|autumn|winter|spring)[[:space:]/-]*(20[0-9]{2})\M|\m(20[0-9]{2})[[:space:]/-]*(summer|fall|autumn|winter|spring)\M|(?:^|;)[[:space:]]*(summer|fall|autumn|winter|spring)[[:space:]]*(?=;|$)',
                        'g') as m) as season_keys,
         regexp_split_to_array(
           lower(regexp_replace(j.location, '[[:space:]]*\((remote|hybrid|on[ -]?site)\)', '', 'gi')),
           '[[:space:]]*[,;/|][[:space:]]*|[[:space:]]+-[[:space:]]+|[\r\n]+') as places
    from vansh_groups j
),
regions (name, code) as (
  select name, code
    from unnest(
      array['alabama','alaska','arizona','arkansas','california','colorado','connecticut','delaware',
            'district of columbia','florida','georgia','hawaii','idaho','illinois','indiana','iowa',
            'kansas','kentucky','louisiana','maine','maryland','massachusetts','michigan','minnesota',
            'mississippi','missouri','montana','nebraska','nevada','new hampshire','new jersey','new mexico',
            'new york','north carolina','north dakota','ohio','oklahoma','oregon','pennsylvania','rhode island',
            'south carolina','south dakota','tennessee','texas','utah','vermont','virginia','washington',
            'west virginia','wisconsin','wyoming','alberta','british columbia','manitoba','new brunswick',
            'newfoundland and labrador','nova scotia','ontario','prince edward island','quebec','saskatchewan'],
      array['al','ak','az','ar','ca','co','ct','de','dc','fl','ga','hi','id','il','in','ia',
            'ks','ky','la','me','md','ma','mi','mn','ms','mo','mt','ne','nv','nh','nj','nm',
            'ny','nc','nd','oh','ok','or','pa','ri','sc','sd','tn','tx','ut','vt','va','wa',
            'wv','wi','wy','ab','bc','mb','nb','nl','ns','on','pe','qc','sk']
    ) as region(name, code)
), region_keys as (
  select name, code from regions union all select code, code from regions
), standalone_cities (name, city, region) as (
  -- Bare names supply evidence only when they name a specific city in our feeds.
  -- For example, bare New York or Portland could mean multiple places.
  values ('atlanta','atlanta','ga'), ('austin','austin','tx'), ('boston','boston','ma'),
         ('chicago','chicago','il'), ('dallas','dallas','tx'), ('denver','denver','co'),
         ('houston','houston','tx'), ('los angeles','los angeles','ca'),
         ('miami','miami','fl'), ('mountain view','mountain view','ca'),
         ('new york city','new york','ny'), ('nyc','new york','ny'),
         ('palo alto','palo alto','ca'), ('pittsburgh','pittsburgh','pa'),
         ('san diego','san diego','ca'), ('san francisco','san francisco','ca'),
         ('san jose','san jose','ca'), ('seattle','seattle','wa'),
         ('toronto','toronto','on')
), city_parts as materialized (
  select j.kind, j.group_identity, j.is_jobright, j.company_key, j.title_key,
         j.anchor_first_seen, j.live_until, j.has_open, j.has_closed_board, j.season_keys,
         trim(part) as city,
         case when trim(j.places[part_index::int - 2]) in ('us','usa','united states','canada')
              then trim(j.places[part_index::int - 1])
              else trim(j.places[part_index::int + 1])
          end as region
    from jobright_text j cross join lateral unnest(j.places) with ordinality p(part, part_index)
   where cardinality(j.title_key) > 0 and j.company_key <> ''
), city_keys as (
  select p.kind, p.group_identity, p.is_jobright, p.company_key, p.title_key, p.anchor_first_seen, p.live_until,
         p.has_open, p.has_closed_board, p.season_keys,
         case when r.code = 'ny' and p.city in ('new york city','nyc') then 'new york' else p.city end as city,
         r.code as region
    from city_parts p join region_keys r on r.name = p.region
   where p.city ~ '^[[:alpha:]][[:alpha:] .''-]{2,}$'
     and p.city !~ '\m(remote|hybrid|location|locations|nationwide|anywhere|onsite|global)\M'
     and p.city not in ('united states','united states of america','usa','canada','united kingdom','north america')
     and (not exists (select from region_keys state where state.name = p.city)
          or (p.city = 'new york' and r.code = 'ny')
          or (p.city = 'washington' and r.code = 'dc'))
  union all
  select p.kind, p.group_identity, p.is_jobright, p.company_key, p.title_key, p.anchor_first_seen, p.live_until,
         p.has_open, p.has_closed_board, p.season_keys, c.city, c.region
    from city_parts p join standalone_cities c on c.name = p.city
   where not exists (select from region_keys r where r.name = p.region)
), company_aliases (long_name, short_name) as (
  -- Known prefixes from the feed's company spellings. A lone leading word
  -- can identify a different employer, such as Sierra and Sierra Nevada.
  values ('anduril industries','anduril'), ('astranis space technologies','astranis'),
         ('marvell technology','marvell'), ('palantir technologies','palantir'),
         ('rocket lab usa','rocket lab'), ('samsung research america sra','samsung research america'),
         ('susquehanna international group','susquehanna'), ('tower research capital','tower research'),
         ('woven by toyota','woven')
),
jobright_keys as materialized (
  -- Each side emits its full name and, when safe, a shorter whole-word alias.
  -- One side must use its full name, so two companies sharing a prefix do not match.
  select c.*, k.company, k.company = c.company_key as full_company,
         hashtext(concat_ws('|', k.company, c.title_key, c.city, c.region)) as match_hash
    from city_keys c
    left join company_aliases a on a.long_name = c.company_key
    cross join lateral (values (c.company_key),
      (coalesce(a.short_name, (regexp_match(c.company_key, '^(.+ .+) (technologies|technology)$'))[1]))) k(company)
   where k.company is not null
),
jobright_candidates as (
  select distinct j.kind, j.group_identity as jobright_identity, o.group_identity as other_identity,
         -- Recently closed boards compete with open targets so an ambiguous closure
         -- cannot hide an unrelated Jobright posting. Closed list copies preserve
         -- history only as a fallback when neither side has a stronger candidate.
         case when j.has_open and (o.has_open or o.has_closed_board) then 0 else 1 end as priority
    from jobright_keys j cross join match_window w join jobright_keys o
      on j.match_hash = o.match_hash and j.kind is not distinct from o.kind
     and j.company = o.company and j.title_key = o.title_key and j.city = o.city and j.region = o.region
     and (j.full_company or o.full_company)
     and o.anchor_first_seen <= j.live_until + w.duration
     and j.anchor_first_seen <= o.live_until + w.duration
     and (cardinality(j.season_keys) = 0 or cardinality(o.season_keys) = 0 or exists (
       select from unnest(j.season_keys) as jt(term) cross join unnest(o.season_keys) as ot(term)
        where split_part(jt.term, ' ', 1) = split_part(ot.term, ' ', 1)
          and (jt.term = ot.term or right(jt.term, 1) = ' ' or right(ot.term, 1) = ' ')
     ))
   where j.is_jobright and not o.is_jobright and (j.has_open or o.has_open)
),
jobright_matches as materialized (
  select kind, jobright_identity, other_identity
    from (
      select *,
             min(priority) over (partition by kind, jobright_identity) as jobright_priority,
             min(priority) over (partition by kind, other_identity) as other_priority,
             count(*) over (partition by kind, jobright_identity, priority) as jobright_count,
             count(*) over (partition by kind, other_identity, priority) as other_count
        from jobright_candidates
    ) as counted
   where priority = jobright_priority and priority = other_priority and jobright_count = 1 and other_count = 1
),
jobright_groups as materialized (
  select j.kind, j.group_identity as jobright_identity, o.group_identity as other_identity,
         case when o.has_open then o.group_identity else j.group_identity end as visible_identity,
         o.has_closed_board or j.has_closed_board as has_closed_board,
         least(j.first_seen, o.first_seen) as first_seen,
         -- The shown copy keeps its own sighting: a later one on Jobright must not
         -- reopen a link that its own feed reports as closed.
         case when o.has_open then o.last_seen else j.last_seen end as last_seen,
         array(select distinct identity
                 from unnest(j.member_identities || o.member_identities) as members(identity)
                order by identity) as member_identities,
         array(select distinct term from unnest(j.terms || o.terms) as all_terms(term) order by term) as terms,
         -- The site derives the same role ID it used before the merge.
         case when (j.company, j.title) <> (o.company, o.title) then
           case when o.has_open then jsonb_build_array(jsonb_build_object('company', j.company, 'title', j.title))
                else jsonb_build_array(jsonb_build_object('company', o.company, 'title', o.title))
            end
          end as member_role_labels
    from jobright_matches m
    join vansh_groups j on j.group_identity = m.jobright_identity and j.kind is not distinct from m.kind
    join vansh_groups o on o.group_identity = m.other_identity and o.kind is not distinct from m.kind
),
jobright_members as (
  select jobright_identity as group_identity, g.* from jobright_groups g
  union all
  select other_identity, g.* from jobright_groups g
), visible as materialized (
  select j.id, j.identity, j.company, j.title, j.location, j.url,
         coalesce(m.terms, j.terms) as terms, j.source, j.category,
         coalesce(m.first_seen, j.first_seen) as first_seen,
         coalesce(m.last_seen, j.last_seen) as last_seen,
         coalesce(m.member_identities, j.member_identities) as member_identities,
         m.member_role_labels, j.kind
    from vansh_groups j left join jobright_members m
      on m.group_identity = j.group_identity and m.kind is not distinct from j.kind
   where j.has_open and not coalesce(m.has_closed_board, j.has_closed_board)
     and (m.visible_identity is null or m.visible_identity = j.group_identity)
), shared as (
  -- An exact posting identity can occur in both lists. Keep the internship
  -- visible, with its original members and metadata. Keep the other group's history.
  select v.id, v.kind, bool_or(v.kind = 'internship') over (partition by member.identity) as has_internship
    from visible v cross join lateral unnest(v.member_identities) member(identity)
)
select v.* from visible v
 where v.id not in (select s.id from shared s where s.kind = 'new_grad' and s.has_internship);

create unique index feed_jobs_snapshot_next_id_idx on public.feed_jobs_snapshot_next (id);
create index feed_jobs_snapshot_next_last_seen_idx on public.feed_jobs_snapshot_next (last_seen desc, id);
create index feed_jobs_snapshot_next_first_seen_idx on public.feed_jobs_snapshot_next (first_seen desc, id);
create index feed_jobs_snapshot_next_members_idx on public.feed_jobs_snapshot_next using gin (member_identities);
revoke all on public.feed_jobs_snapshot_next from public, anon, authenticated;
grant select on public.feed_jobs_snapshot_next to anon, authenticated;

create or replace view public.feed_jobs with (security_invoker = true) as
select id, identity, company, title, location, url, terms, source, category, first_seen,
       last_seen, member_identities, member_role_labels, kind from public.feed_jobs_snapshot_next;

-- The refresh and tracker functions still resolve the original snapshot name.
drop materialized view public.feed_jobs_snapshot;
alter materialized view public.feed_jobs_snapshot_next rename to feed_jobs_snapshot;
alter index public.feed_jobs_snapshot_next_id_idx rename to feed_jobs_snapshot_id_idx;
alter index public.feed_jobs_snapshot_next_last_seen_idx rename to feed_jobs_snapshot_last_seen_idx;
alter index public.feed_jobs_snapshot_next_first_seen_idx rename to feed_jobs_snapshot_first_seen_idx;
alter index public.feed_jobs_snapshot_next_members_idx rename to feed_jobs_snapshot_members_idx;

create or replace function public.save_job(p_job_id text, p_status text)
returns table (job_id text, updated_at timestamptz, status text)
language plpgsql security invoker set search_path = '' as $$
declare
  caller_id uuid := auth.uid();
  requested_identity text;
  requested_kind text;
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
  select j.identity, j.kind into requested_identity, requested_kind from public.jobs j where j.id = p_job_id;
  if not found then
    raise exception 'Job no longer exists' using errcode = '23503';
  end if;
  select f.member_identities into group_identities
    from public.feed_jobs_snapshot f where f.kind = requested_kind and f.member_identities @> array[requested_identity];

  return query
    select u.job_id, u.updated_at, u.status::text
      from public.user_jobs u join public.jobs j on j.id = u.job_id
     where u.user_id = caller_id and j.kind = requested_kind
       and j.identity = any(coalesce(group_identities, array[requested_identity]))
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

create or replace function public.record_feed_changes() returns void
language plpgsql security definer set search_path = '' set timezone = 'UTC' as $$
declare
  recorded_at timestamptz := date_trunc('milliseconds', clock_timestamp());
  cutoff timestamptz := recorded_at - interval '1080 hours';
  previous public.feed_change_state%rowtype;
  next_version bigint;
  names text[];
  changed boolean;
  pruned_version bigint;
  observed_generation bigint;
  closures jsonb;
begin
  select * into strict previous from public.feed_change_state where id for update;
  next_version := previous.version + 1;
  select coalesce(array_agg(name order by name), '{}') into names from public.default_top_companies;

  -- Read the large posting document only after a new publication. Subsequent
  -- pipeline runs use the compact closure list to detect exact reopen crossings.
  select p.generated_ms,
         case when p.generated_ms = previous.posting_generation then previous.closure_status
              else jsonb_build_array(
                jsonb_build_object('updated', p.payload#>'{simplify,updated}', 'closed', p.payload#>'{simplify,closed}'),
                jsonb_build_object('updated', p.payload#>'{vanshb03,updated}', 'closed', p.payload#>'{vanshb03,closed}')
              ) end
    into observed_generation, closures from public.posting_snapshot p where p.id;
  closures := coalesce(closures, '[]'::jsonb);

  with statuses as materialized (
    select status, (status->>'updated')::numeric as observed_ms
      from jsonb_array_elements(closures) as s(status)
     where jsonb_typeof(status->'updated') = 'number'
  ), observations as materialized (
    select closed.id, max(observed_ms) as observed_ms
      from statuses
     cross join lateral jsonb_array_elements_text(case when jsonb_typeof(status->'closed') = 'array'
                                                       then status->'closed' else '[]'::jsonb end) closed(id)
     where observed_ms > extract(epoch from recorded_at - interval '48 hours') * 1000
       and observed_ms <= extract(epoch from recorded_at) * 1000
     group by closed.id
  ), live as materialized (
    select f.id, f.last_seen, o.observed_ms,
           -- Preserve existing fingerprints for the default kind on migration.
           decode(md5(row(f.identity, f.company, f.title, f.location, f.url, f.source,
                          f.terms, f.category, f.first_seen, f.member_identities, f.member_role_labels)::text
                      || case when f.kind = 'internship' then '' else ':' || f.kind end), 'hex') as fingerprint
      from public.feed_jobs f left join observations o on o.id = f.id
     where f.last_seen >= cutoff
  ), upserts as (
    insert into public.feed_change_rows as r (id, fingerprint, last_seen, version)
      select l.id, l.fingerprint, l.last_seen, next_version
        from live l left join public.feed_change_rows old on old.id = l.id
       where old.fingerprint is distinct from l.fingerprint
          or old.last_seen > l.last_seen
          -- Renew the lower bound several days before expiry. Stagger by ID
          -- so jobs first published together do not all need a renewal together.
          or (old.last_seen < cutoff + interval '3 days'
                + (abs(hashtext(l.id)::bigint) % 96) * interval '1 hour'
              and old.last_seen < l.last_seen)
          -- Mirror the site's millisecond comparison for posting-status closures.
          or (date_trunc('milliseconds', old.last_seen) <= to_timestamp(l.observed_ms::double precision / 1000)
              and date_trunc('milliseconds', l.last_seen) > to_timestamp(l.observed_ms::double precision / 1000))
    on conflict (id) do update set fingerprint = excluded.fingerprint, last_seen = excluded.last_seen,
      version = excluded.version, removed_at = null
    returning 1
  ), removals as (
    update public.feed_change_rows r
       set fingerprint = null, last_seen = null, version = next_version, removed_at = recorded_at
     where r.removed_at is null and not exists (select from live l where l.id = r.id)
    returning 1
  )
  select exists (select from upserts) or exists (select from removals) into changed;

  with pruned as (
    delete from public.feed_change_rows
     where removed_at < recorded_at - interval '7 days'
    returning version
  )
  select max(version) into pruned_version from pruned;

  update public.feed_change_state
     set version = case when changed or names <> previous.companies then next_version else previous.version end,
         refreshed_at = recorded_at,
         min_version = greatest(previous.min_version, pruned_version),
         companies = names,
         companies_version = case when names <> previous.companies then next_version else previous.companies_version end,
         posting_generation = observed_generation,
         closure_status = closures
   where id;
end;
$$;
create or replace function public.read_feed_changes(since_version bigint default null) returns jsonb
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with head as (
    select s.*, coalesce(since_version < min_version or since_version > version, false) as reset
      from public.feed_change_state s where id
  ), changes as materialized (
    select r.* from public.feed_change_rows r cross join head h
     where h.refreshed_at is not null and not h.reset
       and r.version > coalesce(since_version, -1)
  )
  select jsonb_build_object(
    'version', h.version, 'updatedAt', floor(extract(epoch from h.refreshed_at) * 1000), 'reset', h.reset,
    'jobs', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', f.id, 'identity', f.identity, 'company', f.company, 'title', f.title,
        'location', f.location, 'url', f.url, 'source', f.source, 'terms', f.terms,
        'category', f.category, 'kind', f.kind, 'first_seen', f.first_seen, 'last_seen', r.last_seen,
        'member_identities', f.member_identities, 'member_role_labels', f.member_role_labels))
        from changes r join public.feed_jobs f on f.id = r.id where r.removed_at is null
    ), '[]'::jsonb),
    'removed', coalesce((select jsonb_agg(r.id) from changes r
                          where since_version is not null and r.removed_at is not null), '[]'::jsonb)
  ) || case when since_version is null or h.companies_version > since_version
           then jsonb_build_object('companies', h.companies) else '{}'::jsonb end
    from head h
$$;

-- Keep the existing RPC grants while limiting job alerts to internships.
create or replace function public.alert_claim(p_worker uuid, p_limit int) returns jsonb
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
      where snapshot.kind = 'internship' and snapshot.member_identities @> array[j.identity]
      order by snapshot.id limit 1
    ) f on true
    join lateral (
      select min(copy.first_seen) as first_seen, array_agg(k.fingerprint) as keys
      from public.jobs copy cross join lateral unnest(public.alert_job_keys(copy)) k(fingerprint)
      where copy.kind = 'internship' and copy.identity = any(coalesce(f.member_identities, array[j.identity]))
    ) posting on posting.first_seen > (select min(v.since) from viewers v where v.kind = 'jobs')
    where j.first_seen > (select min(v.since) from viewers v where v.kind = 'jobs')
      and j.kind = 'internship' and j.first_seen <= tick_at and j.closed_at is null and not j.alert_suppressed
  ), book as materialized (
    select r.*, array(select k.key_number from public.alert_ledger_keys k
                     where k.fingerprint = any(r.keys)
                       and k.touched_on >= (tick_at at time zone 'UTC')::date - 35) as key_numbers
    from recent r
  ), tracked as materialized (
    select v.user_id, j.identity, public.alert_job_keys(j) as keys
    from (select distinct user_id from viewers where kind = 'jobs') v
    join public.user_jobs u using (user_id) join public.jobs j on j.id = u.job_id
    where j.kind = 'internship'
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

create or replace function public.alert_create_batch(p_worker uuid, p_user uuid, p_channel text, p_kind text,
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
      where j.kind = 'internship' and j.identity = any(p_identities) and j.closed_at is null and not j.alert_suppressed
        and j.first_seen > greatest(s.consented_at, s.cursor_at - interval '1 hour')
        and j.first_seen <= p_through
    ), grouped as materialized (
      -- Only jobs with several copies need their group. One pass over those keeps a 1,500-job digest fast;
      -- a lookup per job, or an array overlap with every job, took several times longer.
      select distinct on (p.identity) p.identity, f.id, f.member_identities
      from public.feed_jobs_snapshot f cross join lateral unnest(f.member_identities) member(identity)
      join picked p on p.identity = member.identity
      where f.kind = 'internship' and cardinality(f.member_identities) > 1
      order by p.identity, f.id
    ), members as materialized (
      select p.identity, coalesce(f.id, 'identity:' || p.identity) as group_id, member.identity as member_identity
      from picked p left join grouped f on f.identity = p.identity
      cross join lateral unnest(coalesce(f.member_identities, array[p.identity])) member(identity)
    ), posting as materialized (
      select m.identity, m.group_id, array_agg(k.fingerprint) as keys
      from members m join public.jobs copy on copy.kind = 'internship' and copy.identity = m.member_identity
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
