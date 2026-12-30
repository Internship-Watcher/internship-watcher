-- Run with psql -X -f supabase/tests/jobright_feed_benchmark.sql against a disposable
-- local database with the migrations through 20261231000100 applied and no jobs.
-- The fixtures and migration are rolled back together. Timings include the
-- concurrent refresh and its index maintenance. The plans isolate the defining SELECT.
\set ON_ERROR_STOP on
\timing on
begin;

do $$ begin
  if exists (select from public.jobs) or exists (
    select from information_schema.columns
     where table_schema = 'public' and table_name = 'feed_jobs' and column_name = 'member_role_labels'
  ) then
    raise exception 'Use an empty local database migrated through 20261231000100';
  end if;
end $$;

with employers (company) as (
  select (array['Aperture','Juniper','Cobalt','Halcyon','Bluebird','Northstar','Veridian',
                'Cypress','Meridian','Kestrel','Sundial','Indigo','Redwood','Evergreen','Granite'])[1 + n % 15]
         || ' ' ||
         (array['Robotics','Analytics','Research','Aerospace','Health','Energy','Networks',
                'Games','Computing','Capital','Materials','Security','Motors','Semiconductor',
                'Manufacturing','Design','Learning','Media','Biosciences','Automation'])[1 + n / 15]
    from generate_series(0, 299) n
), seed as (
  select n, company_number * 30 + n + 1 as posting, company
    from (select row_number() over (order by company) - 1 as company_number, company from employers) e
    cross join generate_series(0, 29) n
), openings as (
  select posting, company,
         (array['Software Engineering','Data Science','Applied Research','Mechanical Engineering','Product Design',
                'Business Analytics','Security Engineering','Product Management','Firmware Engineering','Machine Learning'])
           [1 + n % 10] as specialty,
         (array['Seattle, WA','Austin, TX','New York, NY','San Francisco, CA','Boston, MA',
                'San Jose, CA','Chicago, IL','Denver, CO','Pittsburgh, PA','Toronto, ON',
                'Remote','United States','2 Locations','Seattle, WA; Austin, TX','New York, NY / Boston, MA'])
           [1 + (posting / 30 + n / 10) % 15] as location,
         case when posting > 1600 and posting % 10 < 4 then 'jobright'
              when posting > 1600 and posting % 10 = 4 then 'simplify'
              else (array['greenhouse','lever','ashby','workday','smartrecruiters'])[1 + posting % 5]
          end as origin
    from seed
), copies as (
  select o.*, origin as source, false as duplicate from openings o
  union all
  select o.*, 'jobright', true from openings o
   where posting <= 1600
  union all
  select o.*, case when posting % 2 = 0 then 'vanshb03' else 'simplify' end, true
    from openings o where posting <= 400
)
insert into public.jobs (id, identity, company, title, location, url, terms, source, first_seen, last_seen, closed_at)
select source || ':bench-' || posting,
       case when source = 'simplify' and duplicate then origin else source end || ':bench-' || posting,
       company || case when source = 'jobright' and duplicate and posting % 2 = 0 then ', Inc.' else '' end,
       case when source = 'jobright' and duplicate and posting % 3 = 0 then specialty || ' Systems Intern'
            when source = 'jobright' and duplicate then 'Internship: ' || specialty else specialty || ' Intern' end,
       case when source = 'jobright' and duplicate and posting % 4 = 0 then 'Remote' else location end,
       case when source = 'vanshb03' then 'https://go.vansh.nyc/' else 'https://' || source || '.example/' end || posting,
       case when posting % 5 <> 0 then '{}'::text[] when source = 'jobright' and posting % 11 = 0 then array['Fall 2027']
            else array['Summer 2027'] end,
       source,
       now() - make_interval(days => (posting % 55)::int + case when duplicate then 2 else 0 end),
       now() - make_interval(days => (posting % 4)::int),
       case when posting % 9 = 0 and not duplicate then now() - interval '1 day' end
  from copies;

analyze public.jobs;
select source, count(*) as rows from public.jobs group by source order by source;

\echo Before: warm-up refresh
select public.refresh_feed_snapshot();
\echo Before: three timed refreshes, then feed size and defining query plan
select 'select public.refresh_feed_snapshot();' from generate_series(1, 3) \gexec
select count(*) as cards, pg_total_relation_size('public.feed_jobs_snapshot') as snapshot_bytes from public.feed_jobs;
select 'explain (analyze, buffers) ' || pg_get_viewdef('public.feed_jobs_snapshot'::regclass) \gexec

\ir ../migrations/20270101000200_jobright_feed_dedup.sql
\echo After: warm-up refresh
select public.refresh_feed_snapshot();
\echo After: three timed refreshes, then feed size and defining query plan
select 'select public.refresh_feed_snapshot();' from generate_series(1, 3) \gexec
select count(*) as cards, pg_total_relation_size('public.feed_jobs_snapshot') as snapshot_bytes from public.feed_jobs;
select 'explain (analyze, buffers) ' || pg_get_viewdef('public.feed_jobs_snapshot'::regclass) \gexec

rollback;
