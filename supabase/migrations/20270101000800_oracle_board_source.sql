-- Include Oracle in direct-board precedence and closure.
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
),
vansh_groups as materialized (
  -- Select the same representative as before, retaining closed groups for Jobright matching.
  select distinct on (j.group_identity)
         j.group_identity, j.id, j.identity, j.company, j.title, j.location, j.url, j.source, j.category,
         coalesce(v.terms, j.terms) as terms, coalesce(v.first_seen, j.first_seen) as first_seen,
         coalesce(v.last_seen, j.last_seen) as last_seen,
         coalesce(v.member_identities, array[j.identity]) as member_identities,
         coalesce(v.has_open, j.has_open) and j.closed_at is null as has_open,
         coalesce(v.has_closed_board, j.has_closed_board) as has_closed_board,
         anchor.first_seen as anchor_first_seen, anchor.live_until, anchor.source = 'jobright' as is_jobright
    from grouped j join exact_jobs anchor on anchor.identity = j.group_identity
    left join group_summary v on v.group_identity = j.group_identity
   order by j.group_identity, (j.closed_at is null) desc, j.shortlink,
            (j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters', 'oracle')) desc,
            j.first_seen, j.id
),
jobright_text as materialized (
  select j.group_identity, j.is_jobright, j.has_open, j.has_closed_board,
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
  select j.group_identity, j.is_jobright, j.company_key, j.title_key,
         j.anchor_first_seen, j.live_until, j.has_open, j.has_closed_board, j.season_keys,
         trim(part) as city,
         case when trim(j.places[part_index::int - 2]) in ('us','usa','united states','canada')
              then trim(j.places[part_index::int - 1])
              else trim(j.places[part_index::int + 1])
          end as region
    from jobright_text j cross join lateral unnest(j.places) with ordinality p(part, part_index)
   where cardinality(j.title_key) > 0 and j.company_key <> ''
), city_keys as (
  select p.group_identity, p.is_jobright, p.company_key, p.title_key, p.anchor_first_seen, p.live_until,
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
  select p.group_identity, p.is_jobright, p.company_key, p.title_key, p.anchor_first_seen, p.live_until,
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
  select distinct j.group_identity as jobright_identity, o.group_identity as other_identity,
         -- Recently closed boards compete with open targets so an ambiguous closure
         -- cannot hide an unrelated Jobright posting. Closed list copies preserve
         -- history only as a fallback when neither side has a stronger candidate.
         case when j.has_open and (o.has_open or o.has_closed_board) then 0 else 1 end as priority
    from jobright_keys j cross join match_window w join jobright_keys o
      on j.match_hash = o.match_hash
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
  select jobright_identity, other_identity
    from (
      select *,
             min(priority) over (partition by jobright_identity) as jobright_priority,
             min(priority) over (partition by other_identity) as other_priority,
             count(*) over (partition by jobright_identity, priority) as jobright_count,
             count(*) over (partition by other_identity, priority) as other_count
        from jobright_candidates
    ) as counted
   where priority = jobright_priority and priority = other_priority and jobright_count = 1 and other_count = 1
),
jobright_groups as materialized (
  select j.group_identity as jobright_identity, o.group_identity as other_identity,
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
    join vansh_groups j on j.group_identity = m.jobright_identity
    join vansh_groups o on o.group_identity = m.other_identity
),
jobright_members as (
  select jobright_identity as group_identity, g.* from jobright_groups g
  union all
  select other_identity, g.* from jobright_groups g
)
select j.id, j.identity, j.company, j.title, j.location, j.url,
       coalesce(m.terms, j.terms) as terms, j.source, j.category,
       coalesce(m.first_seen, j.first_seen) as first_seen,
       coalesce(m.last_seen, j.last_seen) as last_seen,
       coalesce(m.member_identities, j.member_identities) as member_identities,
       m.member_role_labels
  from vansh_groups j left join jobright_members m using (group_identity)
 where j.has_open and not coalesce(m.has_closed_board, j.has_closed_board)
   and (m.visible_identity is null or m.visible_identity = j.group_identity);

create unique index feed_jobs_snapshot_next_id_idx on public.feed_jobs_snapshot_next (id);
create index feed_jobs_snapshot_next_last_seen_idx on public.feed_jobs_snapshot_next (last_seen desc, id);
create index feed_jobs_snapshot_next_first_seen_idx on public.feed_jobs_snapshot_next (first_seen desc, id);
create index feed_jobs_snapshot_next_members_idx on public.feed_jobs_snapshot_next using gin (member_identities);
revoke all on public.feed_jobs_snapshot_next from public, anon, authenticated;
grant select on public.feed_jobs_snapshot_next to anon, authenticated;

create or replace view public.feed_jobs with (security_invoker = true) as
select id, identity, company, title, location, url, terms, source, category, first_seen,
       last_seen, member_identities, member_role_labels from public.feed_jobs_snapshot_next;

-- The refresh and tracker functions still resolve the original snapshot name.
drop materialized view public.feed_jobs_snapshot;
alter materialized view public.feed_jobs_snapshot_next rename to feed_jobs_snapshot;
alter index public.feed_jobs_snapshot_next_id_idx rename to feed_jobs_snapshot_id_idx;
alter index public.feed_jobs_snapshot_next_last_seen_idx rename to feed_jobs_snapshot_last_seen_idx;
alter index public.feed_jobs_snapshot_next_first_seen_idx rename to feed_jobs_snapshot_first_seen_idx;
alter index public.feed_jobs_snapshot_next_members_idx rename to feed_jobs_snapshot_members_idx;
