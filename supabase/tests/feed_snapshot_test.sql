-- Exercise snapshot refresh and fuzzy match boundaries on the migrated database.
\set ON_ERROR_STOP on
begin;
set local timezone = 'UTC';

insert into public.jobs (id, identity, company, title, location, url, source, first_seen, last_seen, closed_at)
values ('greenhouse:fixture:refresh', 'refresh-test', 'Fixture', 'Software Intern', 'Seattle',
        'https://board.example/refresh', 'greenhouse', now(), now(), null);

do $$ begin
  assert not exists (select from public.feed_jobs where identity = 'refresh-test'),
    'an insert is invisible until refresh';
end $$;

select public.refresh_feed_snapshot();
update public.jobs set closed_at = now() where identity = 'refresh-test';

do $$ begin
  assert exists (select from public.feed_jobs where identity = 'refresh-test'),
    'a closure is invisible until refresh';
end $$;

set local role service_role;
select public.refresh_feed_snapshot();
reset role;

do $$ begin
  assert not exists (select from public.feed_jobs where identity = 'refresh-test'),
    'the service role refresh publishes the closure';
end $$;

insert into public.jobs (id, identity, company, title, url, source, first_seen, last_seen)
values
  ('simplify:smartrecruiters-copy', 'smartrecruiters:fixture:123', 'Fixture', 'Software Intern',
   'https://jobs.smartrecruiters.com/Fixture/123-software-intern', 'simplify', now() - interval '1 day', now()),
  ('smartrecruiters:Fixture:123', 'smartrecruiters:fixture:123', 'Fixture', 'Software Intern',
   'https://jobs.smartrecruiters.com/Fixture/123', 'smartrecruiters', now(), now());

select public.refresh_feed_snapshot();
do $$ begin
  assert (select id = 'smartrecruiters:Fixture:123' and source = 'smartrecruiters'
            from public.feed_jobs where identity = 'smartrecruiters:fixture:123'),
    'the SmartRecruiters posting outranks the earlier feed copy';
end $$;

update public.jobs set closed_at = now() where id = 'smartrecruiters:Fixture:123';
select public.refresh_feed_snapshot();
do $$ begin
  assert not exists (select from public.feed_jobs where identity = 'smartrecruiters:fixture:123'),
    'the closed SmartRecruiters posting hides the open feed copy';
end $$;

with cases (name, board_first, board_last, board_closed, short_closed) as (
  values ('past-inclusive', interval '-60 days', interval '-31 days', interval '-30 days', null::interval),
         ('past-outside', interval '-60 days', interval '-31 days', interval '-30 days -1 second', null),
         ('future-inclusive', interval '30 days', interval '31 days', null, null),
         ('future-outside', interval '30 days 1 second', interval '31 days', null, null),
         ('long-gap', interval '299 days', interval '300 days', null, interval '20 days'),
         ('future-ambiguity', interval '30 days 1 second', interval '31 days', null, null)
), reference as (
  select timestamptz '2026-02-01 12:00:00+00' as seen
)
insert into public.jobs (id, identity, company, title, location, url, source, first_seen, last_seen, closed_at)
select 'greenhouse:fixture:' || name, 'board-' || name, name, 'Software Intern', 'Seattle',
       'https://board.example/' || name, 'greenhouse', seen + board_first, seen + board_last, seen + board_closed
  from cases cross join reference
union all
select 'vanshb03:' || name, 'short-' || name, name, 'Software Intern', 'Seattle',
       'https://go.vansh.nyc/' || name, 'vanshb03', seen, seen, seen + short_closed
  from cases cross join reference
union all
select 'greenhouse:fixture:recent', 'board-recent', 'future-ambiguity', 'Software Intern', 'Seattle',
       'https://board.example/recent', 'greenhouse', seen, seen, null
  from reference;

select public.refresh_feed_snapshot();

do $$ begin
  assert not exists (select from public.feed_jobs where company = 'past-inclusive'),
    'a board closed exactly 30 days earlier still hides the matched shortlink';
  assert exists (select from public.feed_jobs where identity = 'short-past-outside'),
    'a board closed 30 days and one second earlier leaves the shortlink visible';
  assert (select member_identities = array['board-future-inclusive', 'short-future-inclusive']
            from public.feed_jobs where identity = 'board-future-inclusive'),
    'a board first seen exactly 30 days later still matches';
  assert (select count(*) = 2 from public.feed_jobs where company = 'future-outside'),
    'a board first seen 30 days and one second later stays separate';
  assert (select first_seen = timestamptz '2026-02-01 12:00:00+00' + interval '299 days'
            from public.feed_jobs where identity = 'board-long-gap'),
    'a new board keeps its own first seen even when a long-closed shortlink matches its metadata';
  assert (select member_identities = array['board-recent', 'short-future-ambiguity']
            from public.feed_jobs where identity = 'board-recent'),
    'a future board outside the window does not make an eligible match ambiguous';
end $$;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-000000000301', 'snapshot-save-a@example.test'),
  ('00000000-0000-0000-0000-000000000302', 'snapshot-save-b@example.test');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000301', true);
do $$
declare
  first_save record;
  repeat_save record;
begin
  select * into strict first_save from public.save_job('vanshb03:future-inclusive', 'saved');
  assert first_save.job_id = 'vanshb03:future-inclusive' and first_save.updated_at is not null
    and first_save.status = 'saved', 'saving a shortlink returns its ID, version, and status';
  update public.user_jobs set notes = 'My shortlink notes' where job_id = first_save.job_id
    returning updated_at into first_save.updated_at;
  select * into strict repeat_save from public.save_job('greenhouse:fixture:future-inclusive', 'applied');
  assert repeat_save.job_id = first_save.job_id and repeat_save.updated_at = first_save.updated_at
    and repeat_save.status = 'saved', 'a board save returns the original ID, version, and status';
  assert (select count(*) = 1 from public.user_jobs), 'the merged group has one tracker row';
  assert (select status = 'saved' and notes = 'My shortlink notes'
            from public.user_jobs where job_id = first_save.job_id),
    'saving again leaves the existing status and notes intact';
  assert (select count(*) = 1 from public.user_job_events),
    'saving again creates no tracker event';
  begin
    perform public.save_job('greenhouse:fixture:future-inclusive', 'offer');
    raise exception 'save accepted an invalid status';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.save_job('greenhouse:fixture:future-inclusive', null);
    raise exception 'save accepted a null status';
  exception when invalid_parameter_value then null;
  end;
end $$;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000302', true);
do $$ begin
  assert (select count(*) = 0 from public.user_jobs), 'the second user sees no first-user history';
  begin
    perform public.save_job_for_viewer('greenhouse:fixture:future-inclusive', 'applied',
                                      '00000000-0000-0000-0000-000000000301');
    raise exception 'a stale viewer saved a job onto the second account';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.save_job_for_viewer('greenhouse:fixture:future-inclusive', 'applied', null);
    raise exception 'a missing viewer was accepted';
  exception when insufficient_privilege then null;
  end;
  assert (select count(*) = 0 from public.user_jobs), 'rejected saves leave the second account empty';
  assert (select job_id = 'greenhouse:fixture:future-inclusive' and status = 'applied'
            from public.save_job_for_viewer('greenhouse:fixture:future-inclusive', 'applied', auth.uid())),
    'the second user can save their own board record';
  assert (select job_id = 'greenhouse:fixture:future-inclusive' and status = 'applied'
            from public.save_job('vanshb03:future-inclusive', 'saved')),
    'saving a member of an already-applied group returns the stored applied status';
  assert (select count(*) = 1 from public.user_jobs where status = 'applied'),
    'the second user receives their own applied status';
end $$;
reset role;

do $$ begin
  assert (select status = 'saved' and notes = 'My shortlink notes' from public.user_jobs
            where user_id = '00000000-0000-0000-0000-000000000301'),
    'the second user cannot affect the first user history';
  assert not has_function_privilege('service_role', 'public.save_job(text,text)', 'execute'),
    'only authenticated users have the save RPC grant';
end $$;

set local role anon;
select set_config('request.jwt.claim.sub', '', true);
do $$ begin
  assert not has_function_privilege(current_user, 'public.save_job(text,text)', 'execute'),
    'anon has no execute grant on the save RPC';
  assert not has_function_privilege(current_user, 'public.save_job_for_viewer(text,text,uuid)', 'execute'),
    'anon has no execute grant on the viewer-checked RPC';
  begin
    perform public.save_job('greenhouse:fixture:future-inclusive', 'saved');
    raise exception 'anon executed save_job';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- These copies share an exact identity that the closed direct board hides.
insert into public.jobs (id, identity, company, title, url, source)
values ('simplify:refresh', 'refresh-test', 'Fixture', 'Software Intern',
        'https://board.example/refresh', 'simplify');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000301', true);
do $$ begin
  assert (select job_id = 'greenhouse:fixture:refresh' from public.save_job('greenhouse:fixture:refresh', 'saved')),
    'a missing snapshot row falls back to the job identity';
  assert (select job_id = 'greenhouse:fixture:refresh' from public.save_job('simplify:refresh', 'saved')),
    'the identity fallback still deduplicates exact copies';
end $$;
reset role;

do $$ begin
  assert exists (
    select from pg_indexes
     where schemaname = 'public' and tablename = 'feed_jobs_snapshot'
       and indexname = 'feed_jobs_snapshot_members_idx' and indexdef like '% USING gin (member_identities)'
  ), 'snapshot member lookups have a GIN index';
end $$;

-- An older internship seen today counts as open, not as a new discovery.
insert into public.site_owners (user_id) values ('00000000-0000-0000-0000-000000000301');
insert into public.jobs (id, identity, company, title, url, source, first_seen, last_seen)
values ('greenhouse:fixture:older', 'older-active', 'Fixture', 'Software Intern',
        'https://board.example/older', 'greenhouse', now() - interval '60 days', now());
select public.refresh_feed_snapshot();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000301', true);
do $$ declare metrics jsonb := public.product_metrics(); begin
  assert (select sum((item->>'n')::int) from jsonb_array_elements(metrics->'open_jobs_by_source') item
           where item->>'key' = 'greenhouse') =
         (select count(*) from public.feed_jobs where source = 'greenhouse' and last_seen >= now() - interval '45 days'),
    'analytics includes older active internships in the open feed count';
  assert (select sum((item->>'n')::int) from jsonb_array_elements(metrics->'new_jobs_per_day') item) =
         (select count(*) from public.jobs where first_seen >= now() - interval '30 days'),
    'new source records still use first discovery, not last sighting';
end $$;
reset role;

-- Jobright candidates are counted after exact URL and vanshb03 grouping.
create temporary table jobright_match_cases on commit drop as
select * from (values
    ('normalized', 'Woven by Toyota LLC', 'Woven, Inc.', 'Research Software Intern', 'Software (RESEARCH) internships!',
      'Los Altos, CA; Seattle, Washington', 'Austin, TX / Seattle, WA', array['Summer 2027'], array['N/A'], true),
    ('legal', 'Rivian Automotive Corp.', 'Rivian Automotive L.L.C.', 'Data Intern', 'Data Internship',
      'Irvine, CA', 'Irvine, California', '{}', '{}', true),
    ('palantir', 'Palantir Technologies', 'Palantir', 'Infrastructure Intern', 'Internship: Infrastructure',
      'Denver, CO', 'Denver', array['Autumn 2027'], array['fall 2027'], true),
    ('known-company', 'Anduril Industries LLC', 'Anduril', 'Infrastructure Intern', 'Infrastructure Internship',
      'Boston, MA', 'Boston, MA', '{}', '{}', true),
    ('workday-location', 'Comma Fixture', 'Comma Fixture', 'Platform Intern', 'Platform Intern',
      'USA - CA - Santa Clara', 'Santa Clara, California', '{}', '{}', true),
    ('word-boundary', 'Latticework', 'Lattice', 'Platform Intern', 'Platform Intern',
      'Seattle, WA', 'Seattle, WA', '{}', '{}', false),
    ('prefix-short', 'Box Technologies', 'Box', 'Platform Intern', 'Platform Intern',
      'Seattle, WA', 'Seattle, WA', '{}', '{}', false),
    ('prefix-generic', 'United Technologies', 'United', 'Platform Intern', 'Platform Intern',
      'Seattle, WA', 'Seattle, WA', '{}', '{}', false),
    ('prefix-unrelated', 'Sierra Nevada', 'Sierra', 'Platform Intern', 'Platform Intern',
      'Seattle, WA', 'Seattle, WA', '{}', '{}', false),
    ('prefix-unverified', 'Sierra Technologies', 'Sierra', 'Platform Intern', 'Platform Intern',
      'Seattle, WA', 'Seattle, WA', '{}', '{}', false),
    ('remote', 'Remote Fixture', 'Remote Fixture', 'Platform Intern', 'Platform Intern',
      'Remote', 'Remote, United States', '{}', '{}', false),
    ('state', 'State Fixture', 'State Fixture', 'Platform Intern', 'Platform Intern',
      'California', 'California', '{}', '{}', false),
    ('repeated-state', 'State Fixture Two', 'State Fixture Two', 'Platform Intern', 'Platform Intern',
      'Texas, TX', 'Texas, TX', '{}', '{}', false),
    ('country', 'Country Fixture', 'Country Fixture', 'Platform Intern', 'Platform Intern',
      'Vietnam', 'Vietnam', '{}', '{}', false),
    ('placeholder', 'Placeholder Fixture', 'Placeholder Fixture', 'Platform Intern', 'Platform Intern',
      '2 Locations', '2 Locations', '{}', '{}', false),
    ('empty', 'Empty Fixture', 'Empty Fixture', 'Platform Intern', 'Platform Intern',
      '', '', '{}', '{}', false),
    ('no-city-overlap', 'City Fixture', 'City Fixture', 'Platform Intern', 'Platform Intern',
      'San Mateo, CA', 'San Jose, CA', '{}', '{}', false),
    ('different-regions', 'Region Fixture', 'Region Fixture', 'Platform Intern', 'Platform Intern',
      'Portland, ME', 'Portland, OR', '{}', '{}', false),
    ('conflict', 'Term Fixture', 'Term Fixture', 'Platform Intern', 'Platform Intern',
      'Seattle, WA', 'Seattle, WA', array['Fall 2027'], array['Summer 2027'], false),
    ('season-only', 'Bare Term Fixture', 'Bare Term Fixture', 'Platform Intern', 'Platform Intern',
      'Seattle, WA', 'Seattle, WA', array['Fall'], array['Summer'], false),
    ('spring-framework', 'Framework Fixture', 'Framework Fixture', 'Java Spring Intern', 'Java Spring Internship',
      'Seattle, WA', 'Seattle, WA', array['Fall 2027'], array['Summer 2027'], false),
    ('title-term-order', 'Season Fixture', 'Season Fixture', 'Spring 2027 Fall 2026 Software Intern',
      'Spring 2026 Fall 2027 Software Intern', 'Seattle, WA', 'Seattle, WA', '{}', '{}', false),
    ('different-title', 'Title Fixture', 'Title Fixture', 'Platform Intern', 'Privacy Intern',
      'Seattle, WA', 'Seattle, WA', '{}', '{}', false),
    ('cpp-csharp', 'Language Fixture', 'Language Fixture', 'C++ Developer Intern', 'C# Developer Intern',
      'Seattle, WA', 'Seattle, WA', '{}', '{}', false),
    ('cpp-same', 'Same Language Fixture', 'Same Language Fixture', 'C++ Developer Intern', 'Developer Internship, C++',
      'Seattle, WA', 'Seattle, WA', '{}', '{}', true),
    ('empty-title-key', 'No Title Fixture', 'No Title Fixture', 'Internship', 'Intern',
      'Seattle, WA', 'Seattle, WA', '{}', '{}', false)
) as cases (name, board_company, jr_company, board_title, jr_title, board_location, jr_location, board_terms, jr_terms, merges);

with copies as (
  select name, 'greenhouse' as source, board_company as company, board_title as title,
         board_location as location, board_terms as terms from jobright_match_cases
  union all
  select name, 'jobright', jr_company, jr_title, jr_location, jr_terms from jobright_match_cases
)
insert into public.jobs (id, identity, company, title, location, url, terms, source, first_seen, last_seen)
select source || ':jr-' || name, source || ':jr-' || name, company, title, location,
       'https://' || source || '.example/jr-' || name, terms, source,
       case when source = 'jobright' then now() - interval '2 days' else now() - interval '1 day' end, now()
  from copies;
-- The board copy was last seen an hour before its Jobright copy.
update public.jobs set last_seen = now() - interval '1 hour' where id = 'greenhouse:jr-normalized';

select public.refresh_feed_snapshot();

do $$ declare failures text; begin
  select string_agg(c.name, ', ' order by c.name) into failures
    from jobright_match_cases c
   where (exists (select from public.feed_jobs f where f.id = 'jobright:jr-' || c.name)) = c.merges;
  assert failures is null, 'unexpected Jobright visibility: ' || failures;
  assert (select id = 'greenhouse:jr-normalized'
                 and member_identities @> array['greenhouse:jr-normalized', 'jobright:jr-normalized']
                 and first_seen = now() - interval '2 days'
                 and last_seen = now() - interval '1 hour'
                 and member_role_labels @> '[{"company":"Woven, Inc.","title":"Software (RESEARCH) internships!"}]'
            from public.feed_jobs where identity = 'greenhouse:jr-normalized'),
    'the board keeps its card and inherits the earlier Jobright date and identity, but not a later Jobright sighting';
end $$;

rollback;
