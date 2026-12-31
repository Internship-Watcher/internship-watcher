-- Behaviour tests for the init migration. Every check raises on failure (run with ON_ERROR_STOP).
\set ON_ERROR_STOP on

-- Pipeline data (as the owner, like the service role).
insert into public.jobs (id, identity, company, title, url, source)
values ('greenhouse:acme:1', 'acme|swe intern', 'Acme', 'SWE Intern', 'https://example.com/1', 'greenhouse'),
       ('lever:beta:2', 'beta|ml intern', 'Beta', 'ML Intern', 'https://example.com/2', 'lever');
insert into public.default_top_companies values ('Acme'), ('Gamma');
insert into public.posting_snapshot (generated_ms, payload)
values (1, '{"posting":{},"simplify":{},"vanshb03":{}}');

-- Two sign-ups: A via Discord, B via Google.
insert into auth.users (id, email, raw_user_meta_data) values
  ('00000000-0000-0000-0000-00000000000a', 'a@example.com', '{"full_name": "User A"}'),
  ('00000000-0000-0000-0000-00000000000b', 'b@example.com', '{"name": "User B"}');
insert into auth.identities (user_id, provider, provider_id) values
  ('00000000-0000-0000-0000-00000000000a', 'discord', '111222333444555666'),
  ('00000000-0000-0000-0000-00000000000b', 'google', 'g-123');

do $$ begin
  assert (select count(*) from public.profiles) = 2, 'profiles created on sign-up';
  assert (select count(*) from public.user_preferences) = 2, 'preferences created on sign-up';
  assert (select discord_user_id from public.profiles where email = 'a@example.com') = '111222333444555666', 'discord id recorded';
  assert (select discord_user_id from public.profiles where email = 'b@example.com') is null, 'no discord id for google user';
end $$;

-- Browser roles get the site's exact table grants. Checking effective privileges
-- also catches grants inherited through PUBLIC even when RLS hides rows.
do $$
declare
  item record;
  privilege text;
begin
  for item in select * from (values
    ('profiles', array['SELECT']),
    ('user_preferences', array['SELECT']),
    ('user_job_events', array['SELECT']),
    ('user_jobs', array['SELECT', 'DELETE']),
    ('user_top_company_overrides', array['SELECT', 'INSERT', 'UPDATE', 'DELETE']),
    ('user_top_companies', array['SELECT']),
    ('recommendation_dismissals', array['SELECT', 'INSERT', 'DELETE']),
    ('notifications', array[]::text[]),
    ('site_owners', array[]::text[])
  ) as allowlist(name, allowed)
  loop
    foreach privilege in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
    loop
      assert has_table_privilege('authenticated', 'public.' || item.name, privilege)
        = (privilege = any(item.allowed)), format('authenticated %s on %s', privilege, item.name);
      assert not has_table_privilege('anon', 'public.' || item.name, privilege),
        format('anon %s on %s', privilege, item.name);
    end loop;
    if current_setting('server_version_num')::int >= 170000 then
      assert not has_table_privilege('authenticated', 'public.' || item.name, 'MAINTAIN');
      assert not has_table_privilege('anon', 'public.' || item.name, 'MAINTAIN');
    end if;
  end loop;

  for item in select * from (values
    ('profiles', array['display_name', 'notify_dm', 'notify_email']),
    ('user_preferences', array['roles', 'locations', 'terms', 'exclude_roles', 'categories',
                               'keep_unknown_terms', 'only_top_companies', 'follow_up_days']),
    ('user_jobs', array['status', 'notes', 'applied_at', 'follow_up_on'])
  ) as allowlist(name, writable)
  loop
    assert array(select column_name::text from information_schema.columns
      where table_schema = 'public' and table_name = item.name
        and has_column_privilege('authenticated', 'public.' || item.name, column_name, 'UPDATE')
      order by column_name) = array(select unnest(item.writable) as name order by name),
      format('authenticated writable columns on %s', item.name);
    assert not has_any_column_privilege('anon', 'public.' || item.name, 'UPDATE'),
      format('anon writable columns on %s', item.name);
  end loop;

  assert array(select column_name::text from information_schema.columns
    where table_schema = 'public' and table_name = 'user_jobs'
      and has_column_privilege('authenticated', 'public.user_jobs', column_name, 'INSERT')
    order by column_name) = array['job_id', 'status', 'user_id'], 'authenticated insertable columns on user_jobs';
  assert not (select prosecdef from pg_proc where oid = 'public.save_job(text,text)'::regprocedure),
    'saves stay subject to row-level security';

  assert not has_sequence_privilege('authenticated', 'public.user_job_events_id_seq', 'USAGE, SELECT, UPDATE');
  assert not has_sequence_privilege('anon', 'public.user_job_events_id_seq', 'USAGE, SELECT, UPDATE');
end $$;

-- ---------------------------------------------------------------- act as user A
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);

insert into public.user_jobs (user_id, job_id) values ('00000000-0000-0000-0000-00000000000a', 'greenhouse:acme:1');
update public.user_jobs set status = 'applied' where job_id = 'greenhouse:acme:1';
insert into public.user_top_company_overrides values
  ('00000000-0000-0000-0000-00000000000a', 'Gamma', 'remove'),
  ('00000000-0000-0000-0000-00000000000a', 'Beta', 'add');
update public.user_preferences set roles = '{ML}' where user_id = '00000000-0000-0000-0000-00000000000a';
update public.profiles set display_name = 'Updated A' where user_id = auth.uid();

do $$ begin
  assert (select applied_at is not null from public.user_jobs where job_id = 'greenhouse:acme:1'), 'applied_at stamped';
  assert (select follow_up_on = (applied_at + interval '14 days')::date from public.user_jobs
           where job_id = 'greenhouse:acme:1'), 'follow-up defaulted to 14 days';
  assert (select count(*) from public.user_job_events) = 2, 'saved + applied events logged';
  assert (select array_agg(company order by company) from public.user_top_companies) = '{Beta}',
         'the list holds only companies the user added';
  assert (select not only_top_companies from public.user_preferences), 'For you starts open to every company';
  assert (select count(*) from public.profiles) = 1, 'A sees only own profile';
  assert (select display_name from public.profiles) = 'Updated A', 'A can edit own display name';
  assert (select roles from public.user_preferences) = array['ML'], 'A can edit own preferences';
  assert (select count(*) from public.jobs) = 2, 'jobs readable';
end $$;

-- A can dismiss, repeat the same request and undo without creating tracker events.
insert into public.recommendation_dismissals values (auth.uid(), 'beta|ml intern');
insert into public.recommendation_dismissals values (auth.uid(), 'beta|ml intern') on conflict do nothing;
do $$ begin
  assert (select count(*) from public.recommendation_dismissals) = 1, 'dismissal visible to owner';
  delete from public.recommendation_dismissals where user_id = auth.uid() and identity = 'beta|ml intern';
  assert found, 'owner can undo';
  assert (select count(*) from public.user_job_events) = 2, 'undo does not change tracker';
end $$;
insert into public.recommendation_dismissals values (auth.uid(), 'beta|ml intern');

-- A cannot write rows for B, set its own Discord ID, or touch pipeline tables.
do $$ begin
  begin
    insert into public.user_jobs (user_id, job_id) values ('00000000-0000-0000-0000-00000000000b', 'lever:beta:2');
    raise exception 'FAIL: wrote a row for another user';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.user_top_company_overrides values
      ('00000000-0000-0000-0000-00000000000b', 'Beta', 'add');
    raise exception 'FAIL: wrote an override for another user';
  exception when insufficient_privilege then null; end;
  begin
    update public.profiles set discord_user_id = '999' where user_id = '00000000-0000-0000-0000-00000000000a';
    raise exception 'FAIL: changed own discord id';
  exception when insufficient_privilege then null; end;
  begin
    perform 1 from public.state_docs;
    raise exception 'FAIL: read pipeline state';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.jobs (id, identity, company, title, url, source) values ('x', 'x', 'x', 'x', 'x', 'x');
    raise exception 'FAIL: user inserted a job';
  exception when insufficient_privilege then null; end;
end $$;

-- ---------------------------------------------------------------- act as user B
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$ begin
  assert not exists (select from public.recommendation_dismissals), 'B cannot read A dismissals';
  delete from public.recommendation_dismissals;
  assert not found, 'B cannot undo A dismissals';
  begin
    insert into public.recommendation_dismissals values ('00000000-0000-0000-0000-00000000000a', 'other');
    raise exception 'FAIL: dismissed a role for another user';
  exception when insufficient_privilege then null; end;
  assert (select count(*) from public.user_jobs) = 0, 'B cannot see A''s tracker';
  assert (select count(*) from public.user_job_events) = 0, 'B cannot see A''s history';
  assert (select count(*) from public.user_top_companies) = 0, 'B starts with no companies';
  assert (select count(*) from public.posting_snapshot) = 1, 'signed-in users can read posting snapshot';
  begin
    update public.posting_snapshot set generated_ms = 2;
    raise exception 'FAIL: signed-in user updated a posting snapshot';
  exception when insufficient_privilege then null; end;
  begin
    delete from public.posting_snapshot;
    raise exception 'FAIL: signed-in user deleted a posting snapshot';
  exception when insufficient_privilege then null; end;
end $$;
update public.user_jobs set status = 'offer';   -- touches nothing: RLS hides A's rows

-- ---------------------------------------------------------------- anonymous visitor
set role anon;
select set_config('request.jwt.claim.sub', '', false);
do $$ begin
  assert (select count(*) from public.jobs) = 2, 'anon can read jobs';
  perform count(*) from public.feed_jobs;
  begin
    perform public.refresh_feed_snapshot();
    raise exception 'FAIL: anon refreshed feed snapshot';
  exception when insufficient_privilege then null; end;
  assert (select count(*) from public.posting_snapshot) = 1, 'anon can read posting snapshot';
  begin
    insert into public.posting_snapshot (generated_ms, payload)
    values (2, '{"posting":{},"simplify":{},"vanshb03":{}}');
    raise exception 'FAIL: anon inserted a posting snapshot';
  exception when insufficient_privilege then null; end;
  begin
    update public.posting_snapshot set generated_ms = 2;
    raise exception 'FAIL: anon updated a posting snapshot';
  exception when insufficient_privilege then null; end;
  begin
    delete from public.posting_snapshot;
    raise exception 'FAIL: anon deleted a posting snapshot';
  exception when insufficient_privilege then null; end;
  begin
    perform 1 from public.recommendation_dismissals;
    raise exception 'FAIL: anon read dismissals';
  exception when insufficient_privilege then null; end;
  begin
    perform 1 from public.user_jobs;
    raise exception 'FAIL: anon read trackers';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- Jobright candidates expose only open IDs from confirmed missing snapshots.
begin;
insert into public.jobs (id, identity, company, title, url, source, last_seen, closed_at)
select id, id, 'Example', 'Intern', 'https://example.com/job', source,
       now() - age, case when id = 'jobright:aa' then now() end
from (values ('jobright:bb', 'jobright', interval '4 days'),
             ('jobright:cc', 'jobright', interval '3 days'),
             ('jobright:aa', 'jobright', interval '5 days'),
             ('jobright:dd', 'jobright', interval '2 hours'),
             ('jobright:ee', 'jobright', interval '6 days'),
             ('jobright:ff', 'jobright', interval '1 hour'),
             ('greenhouse:acme:3', 'greenhouse', interval '5 days')) as fixture(id, source, age);
insert into public.state_docs (name, kind, value)
select 'missing-feed:jobright', 'value',
       jsonb_build_object('missing', jsonb_object_agg(id, extract(epoch from now() - missing_for)))
from (values ('jobright:bb', interval '3 days'),
             ('jobright:cc', interval '2 days'),
             ('jobright:aa', interval '4 days'),
             ('jobright:dd', interval '1 hour'),
             ('jobright:ff', interval '3 days'),
             ('greenhouse:acme:3', interval '4 days')) as fixture(id, missing_for);

insert into public.jobs (id, identity, company, title, url, source, closed_at)
select id, id, 'Example', 'Intern', url, source, case when id = 'vanshb03:closed' then now() end
from (values
  ('vanshb03:open', 'vanshb03', 'https://example.wd5.myworkdayjobs.com/Example/job/US/Intern'),
  ('vanshb03:closed', 'vanshb03', 'https://example.wd5.myworkdayjobs.com/Example/job/US/Intern'),
  ('simplify:copy', 'simplify', 'https://example.wd5.myworkdayjobs.com/Example/job/US/Intern'),
  ('vanshb03:short', 'vanshb03', 'https://go.vansh.nyc/example'),
  ('vanshb03:spoof', 'vanshb03', 'https://example.wd5.myworkdayjobs.com.evil.test/Example'),
  ('vanshb03:path', 'vanshb03', 'https://evil.test/example.wd5.myworkdayjobs.com/Example')
) as fixture(id, source, url);

do $$ begin
  assert (select 'security_barrier=true' = any(reloptions) from pg_class
          where oid = 'public.workday_link_candidates'::regclass), 'link candidates use a security barrier';
  assert not has_table_privilege('service_role', 'public.workday_link_candidates', 'SELECT'),
    'only the laptop can read link candidates';
end $$;

set local role workday_laptop;
do $$ begin
  assert array(select id from public.jobright_check_candidates limit 8) =
    array['jobright:bb', 'jobright:cc'], 'only pending open Jobright IDs, oldest first';
  assert (select array_agg(column_name::text) from information_schema.columns
          where table_schema = 'public' and table_name = 'jobright_check_candidates') =
    array['id'], 'candidate view exposes only IDs';
  assert not has_table_privilege('workday_laptop', 'public.jobs', 'SELECT'), 'laptop cannot read jobs';
  assert not has_table_privilege('workday_laptop', 'public.state_docs', 'SELECT'), 'laptop cannot read state';
  assert not has_table_privilege('workday_laptop', 'public.jobright_check_candidates',
                                 'INSERT, UPDATE, DELETE'), 'laptop cannot write candidates';
  assert array(select id from public.workday_link_candidates order by id) =
    array['vanshb03:open'], 'only open vanshb03 IDs with a Workday URL';
  assert (select url from public.workday_link_candidates where id = 'vanshb03:open') =
    'https://example.wd5.myworkdayjobs.com/Example/job/US/Intern', 'view returns the Workday URL';
  assert (select array_agg(column_name::text order by ordinal_position) from information_schema.columns
          where table_schema = 'public' and table_name = 'workday_link_candidates') =
    array['id', 'url'], 'link candidates expose only ID and URL';
  assert not has_table_privilege('workday_laptop', 'public.workday_link_candidates',
                                 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
    'laptop cannot write link candidates';
end $$;
set local role anon;
do $$ begin
  begin
    perform id from public.jobright_check_candidates;
    raise exception 'FAIL: anon read Jobright candidates';
  exception when insufficient_privilege then null; end;
  begin
    perform id from public.workday_link_candidates;
    raise exception 'FAIL: anon read Workday link candidates';
  exception when insufficient_privilege then null; end;
end $$;
set local role authenticated;
do $$ begin
  begin
    perform id from public.jobright_check_candidates;
    raise exception 'FAIL: authenticated user read Jobright candidates';
  exception when insufficient_privilege then null; end;
  begin
    perform id from public.workday_link_candidates;
    raise exception 'FAIL: authenticated user read Workday link candidates';
  exception when insufficient_privilege then null; end;
end $$;
rollback;

do $$ begin
  assert (select status from public.user_jobs where job_id = 'greenhouse:acme:1') = 'applied', 'B could not modify A''s row';
end $$;

-- Feed unsave still deletes the viewer's own untouched saved row.
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$ begin
  perform public.save_job('lever:beta:2', 'saved');
  delete from public.user_jobs where user_id = auth.uid() and job_id = 'lever:beta:2'
    and status = 'saved' and notes is null and applied_at is null and follow_up_on is null;
  assert found, 'A can unsave an untouched role';
end $$;

-- Storage bounds: oversized preferences and too many overrides are rejected.
do $$ begin
  begin
    update public.user_preferences set roles = (select array_agg('role' || g) from generate_series(1, 51) g)
     where user_id = '00000000-0000-0000-0000-00000000000a';
    raise exception 'FAIL: oversized preferences accepted';
  exception when check_violation then null; end;
  insert into public.user_top_company_overrides (user_id, company, action)
    select '00000000-0000-0000-0000-00000000000a', 'cap-co-' || g, 'add'
      from generate_series(1, 500 - (select count(*) from public.user_top_company_overrides
                                      where user_id = '00000000-0000-0000-0000-00000000000a')) g
    on conflict do nothing;  -- fill up to exactly the 500 limit (A already has earlier overrides)
  begin
    insert into public.user_top_company_overrides (user_id, company, action)
      values ('00000000-0000-0000-0000-00000000000a', 'one-too-many', 'add');
    raise exception 'FAIL: override cap not enforced';
  exception when program_limit_exceeded then null; end;
  update public.user_top_company_overrides set action = 'remove'
   where user_id = '00000000-0000-0000-0000-00000000000a' and company = 'cap-co-1';
  delete from public.user_top_company_overrides where company like 'cap-co-%';
end $$;
reset role;

-- Removing a tracked role uses the stored copy and version, and clears only its history.
begin;
insert into public.jobs (id, identity, company, title, url, source)
values ('simplify:acme:1', 'acme|swe intern', 'Acme', 'SWE Intern', 'https://example.com/copy', 'simplify');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', true);
select public.save_job('greenhouse:acme:1', 'saved');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', true);
do $$
declare
  stale_version timestamptz;
  current_version timestamptz;
  saved_id text;
begin
  select updated_at into strict stale_version from public.user_jobs where job_id = 'greenhouse:acme:1';
  update public.user_jobs set notes = 'Interview notes' where job_id = 'greenhouse:acme:1'
    returning updated_at into strict current_version;
  assert (select status = 'applied' and notes = 'Interview notes' from public.user_jobs
    where job_id = 'greenhouse:acme:1'), 'fixture is applied with notes';
  assert public.remove_tracked_job(auth.uid(), 'greenhouse:acme:1', stale_version) is false, 'stale removal rejected';
  assert exists (select from public.user_jobs where job_id = 'greenhouse:acme:1' and updated_at = current_version),
    'stale removal keeps the tracker row';
  assert (select count(*) from public.user_job_events where job_id = 'greenhouse:acme:1') = 2,
    'stale removal keeps both events';

  select job_id into strict saved_id from public.save_job('simplify:acme:1', 'saved');
  assert saved_id = 'greenhouse:acme:1', 'saving a feed copy returns the actual tracked job ID';
  assert public.remove_tracked_job(auth.uid(), 'simplify:acme:1', current_version) is false, 'the other copy has no tracker row';
  assert public.remove_tracked_job(auth.uid(), saved_id, current_version) is true, 'removes the applied role with notes';
  assert not exists (select from public.user_jobs where job_id = saved_id), 'tracker row removed';
  assert not exists (select from public.user_job_events where job_id = saved_id), 'tracker history removed';
  assert exists (select from public.user_job_events where job_id = 'lever:beta:2'), 'unrelated job history remains';
  assert public.remove_tracked_job(auth.uid(), saved_id, current_version) is false, 'repeat removal finds no row';

  perform public.save_job(saved_id, 'saved');
  assert (select array_agg(status::text) from public.user_job_events where job_id = saved_id) = array['saved'],
    'saving again starts a fresh history';
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', true);
do $$ begin
  assert (select status from public.user_jobs where job_id = 'greenhouse:acme:1') = 'saved',
    'B keeps its tracker row for the same job';
  assert (select array_agg(status::text) from public.user_job_events where job_id = 'greenhouse:acme:1') = array['saved'],
    'B keeps its history for the same job';
  begin
    perform public.remove_tracked_job('00000000-0000-0000-0000-00000000000a', job_id, updated_at)
      from public.user_jobs where job_id = 'greenhouse:acme:1';
    raise exception 'FAIL: a page showing A removed a role from B';
  exception when insufficient_privilege then null; end;
  assert exists (select from public.user_jobs where job_id = 'greenhouse:acme:1'), 'B keeps the role';
end $$;

select set_config('request.jwt.claim.sub', '', true);
do $$ begin
  begin
    perform public.remove_tracked_job(auth.uid(), 'greenhouse:acme:1', now());
    raise exception 'FAIL: tracker removal without a caller';
  exception when insufficient_privilege then null; end;
end $$;
set local role anon;
do $$ begin
  begin
    perform public.remove_tracked_job(auth.uid(), 'greenhouse:acme:1', now());
    raise exception 'FAIL: anon executed tracker removal';
  exception when insufficient_privilege then null; end;
end $$;
rollback;
do $$ begin
  assert not has_function_privilege('anon', 'public.is_site_owner()', 'EXECUTE');
  assert has_function_privilege('authenticated', 'public.remove_tracked_job(uuid,text,timestamptz)', 'EXECUTE');
  assert not has_function_privilege('anon', 'public.remove_tracked_job(uuid,text,timestamptz)', 'EXECUTE');
  assert not has_function_privilege('service_role', 'public.remove_tracked_job(uuid,text,timestamptz)', 'EXECUTE');
end $$;

-- Date edits preserve deliberate clears and default only on a newly set applied date.
begin;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', true);
do $$
declare
  before_edit public.user_jobs%rowtype;
  after_edit public.user_jobs%rowtype;
begin
  select * into strict before_edit from public.user_jobs where job_id = 'greenhouse:acme:1';
  update public.user_jobs set applied_at = '2026-12-01 12:00:00+00'
    where job_id = before_edit.job_id returning * into strict after_edit;
  assert after_edit.applied_at = '2026-12-01 12:00:00+00'::timestamptz, 'applied date can be corrected';
  assert after_edit.follow_up_on = before_edit.follow_up_on, 'correcting an applied date keeps its follow-up';
  assert after_edit.updated_at > before_edit.updated_at, 'applied date edit advances updated_at';

  before_edit := after_edit;
  update public.user_jobs set follow_up_on = null where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.follow_up_on is null, 'follow-up can be cleared';
  assert after_edit.updated_at > before_edit.updated_at, 'follow-up clear advances updated_at';

  update public.user_jobs set applied_at = '2026-12-02 12:00:00+00' where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.follow_up_on is null, 'correcting an applied date leaves a cleared follow-up empty';
  update public.user_jobs set notes = 'Date corrected' where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.follow_up_on is null, 'notes edit leaves a cleared follow-up empty';
  update public.user_jobs set status = 'saved' where job_id = before_edit.job_id;
  update public.user_jobs set status = 'applied' where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.applied_at = '2026-12-02 12:00:00+00'::timestamptz and after_edit.follow_up_on is null,
    'leaving saved with an existing applied date preserves both dates';

  update public.user_jobs set applied_at = null where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.applied_at is null, 'applied date can be cleared';
  update public.user_jobs set notes = 'Date cleared' where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.applied_at is null, 'notes edit leaves a cleared applied date empty';
  update public.user_jobs set follow_up_on = '2026-12-20' where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.applied_at is null and after_edit.follow_up_on = '2026-12-20'::date,
    'follow-up can be set independently of applied date';
  update public.user_jobs set status = 'interviewing' where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.applied_at is null and after_edit.follow_up_on = '2026-12-20'::date,
    'status edit outside saved leaves a cleared applied date empty';

  update public.user_jobs set status = 'saved' where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.applied_at is null, 'moving to saved leaves the applied date empty';
  update public.user_jobs set status = 'applied', follow_up_on = null where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.applied_at is not null, 'leaving saved again stamps an empty applied date';
  assert after_edit.follow_up_on is null, 'a follow-up cleared in the same write stays empty';

  update public.user_jobs set applied_at = null where job_id = before_edit.job_id;
  update public.user_jobs set applied_at = '2026-12-03 12:00:00+00', follow_up_on = '2026-12-21'
    where job_id = before_edit.job_id returning * into strict after_edit;
  assert after_edit.follow_up_on = '2026-12-21'::date, 'an explicit follow-up wins over the default';
  update public.user_jobs set applied_at = null, follow_up_on = null where job_id = before_edit.job_id;
  update public.user_jobs set applied_at = '2026-12-03 12:00:00+00' where job_id = before_edit.job_id
    returning * into strict after_edit;
  assert after_edit.follow_up_on = (after_edit.applied_at + interval '14 days')::date,
    'setting a previously empty applied date defaults the follow-up';
end $$;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', true);
do $$
declare
  tracked public.user_jobs%rowtype;
begin
  insert into public.user_jobs (user_id, job_id, status) values (auth.uid(), 'greenhouse:acme:1', 'applied')
    returning * into strict tracked;
  assert tracked.applied_at is not null, 'inserting as applied stamps the applied date';
  assert tracked.follow_up_on = (tracked.applied_at + interval '14 days')::date,
    'inserting as applied defaults the follow-up to 14 days';
  update public.user_jobs set applied_at = null, follow_up_on = null
    where user_id = '00000000-0000-0000-0000-00000000000a' and job_id = 'greenhouse:acme:1';
  assert not found, 'B cannot change A''s tracker dates even for the same job';

  update public.user_preferences set follow_up_days = 0 where user_id = auth.uid();
  insert into public.user_jobs (user_id, job_id) values (auth.uid(), 'lever:beta:2')
    returning * into strict tracked;
  assert tracked.applied_at is null and tracked.follow_up_on is null, 'saving leaves both dates empty';
  update public.user_jobs set status = 'applied' where job_id = 'lever:beta:2' returning * into strict tracked;
  assert tracked.applied_at is not null and tracked.follow_up_on is null,
    'first apply stamps the applied date with no follow-up when follow_up_days is zero';
end $$;
rollback;

-- Deleting an account cascades through all of its data, including a linked Discord identity.
insert into public.user_jobs (user_id, job_id) values ('00000000-0000-0000-0000-00000000000b', 'greenhouse:acme:1');
insert into public.user_top_company_overrides values ('00000000-0000-0000-0000-00000000000b', 'Beta', 'add');
insert into public.recommendation_dismissals values ('00000000-0000-0000-0000-00000000000b', 'beta|ml intern');
insert into public.notifications (user_id, job_id, channel) values
  ('00000000-0000-0000-0000-00000000000a', 'greenhouse:acme:1', 'dm'),
  ('00000000-0000-0000-0000-00000000000b', 'greenhouse:acme:1', 'email');
insert into public.site_owners (user_id) values
  ('00000000-0000-0000-0000-00000000000a'), ('00000000-0000-0000-0000-00000000000b');

do $$
declare
  account_a constant uuid := '00000000-0000-0000-0000-00000000000a';
  account_b constant uuid := '00000000-0000-0000-0000-00000000000b';
  user_tables regclass[] := array['auth.identities', 'public.profiles', 'public.user_preferences',
    'public.user_jobs', 'public.user_job_events', 'public.user_top_company_overrides',
    'public.recommendation_dismissals', 'public.notifications', 'public.site_owners']::regclass[];
  user_table regclass;
  has_rows boolean;
  rows_b jsonb;
  original_b jsonb := '{}'::jsonb;
begin
  assert (select discord_user_id from public.profiles where user_id = account_a) = '111222333444555666',
    'the profile still has the linked Discord identity before deletion';
  foreach user_table in array user_tables loop
    execute format('select exists (select from %s where user_id = $1)', user_table) into has_rows using account_a;
    assert has_rows, format('deletion fixture has A rows in %s', user_table);
    execute format('select jsonb_agg(to_jsonb(t) order by to_jsonb(t)) from %s t where user_id = $1', user_table)
      into rows_b using account_b;
    assert rows_b is not null, format('deletion fixture has B rows in %s', user_table);
    original_b := original_b || jsonb_build_object(user_table::text, rows_b);
  end loop;

  delete from auth.users where id = account_a;
  assert found, 'deleted A auth account';
  assert not exists (select from auth.users where id = account_a), 'A auth row gone';
  assert exists (select from auth.users where id = account_b and email = 'b@example.com'), 'B auth row remains';
  foreach user_table in array user_tables loop
    execute format('select exists (select from %s where user_id = $1)', user_table) into has_rows using account_a;
    assert not has_rows, format('A rows deleted from %s', user_table);
    execute format('select jsonb_agg(to_jsonb(t) order by to_jsonb(t)) from %s t where user_id = $1', user_table)
      into rows_b using account_b;
    assert rows_b is not distinct from (original_b -> user_table::text), format('B rows unchanged in %s', user_table);
  end loop;
end $$;
-- B is an ordinary user again for the analytics checks below.
delete from public.site_owners;

select 'ALL RLS TESTS PASSED' as result;

-- Analytics writes are server-only.
set role anon;
select set_config('request.jwt.claim.sub', '', false);
do $$ begin
  begin
    perform public.track_page_view('/test?secret=1', null, null, null, null, null, 'abcdef', 'abcdef');
    raise exception 'FAIL: client wrote page view';
  exception when insufficient_privilege then null; end;
  begin
    perform 1 from public.page_views;
    raise exception 'FAIL: anon read page views';
  exception when insufficient_privilege then null; end;
  begin
    perform public.analytics_summary(now() - interval '1 day', now(), 'hour');
    raise exception 'FAIL: anon called analytics';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$ begin
  begin
    perform public.track_page_view('/test?secret=1', null, null, null, null, null, 'abcdef', 'abcdef');
    raise exception 'FAIL: client wrote page view';
  exception when insufficient_privilege then null; end;
  assert public.is_site_owner() is false, 'an ordinary user is not an owner';
  begin
    perform public.analytics_summary(now() - interval '1 day', now(), 'hour');
    raise exception 'FAIL: non-owner called analytics';
  exception when raise_exception then
    if sqlerrm <> 'forbidden' then raise; end if;
  end;
  begin
    perform public.product_metrics();
    raise exception 'FAIL: non-owner called product metrics';
  exception when raise_exception then
    if sqlerrm <> 'forbidden' then raise; end if;
  end;
end $$;
reset role;

-- First session receives two distinct seeds; next session follows inactivity.
set role service_role;
do $$ begin
  perform public.track_page_view('/test?secret=1', null, null, null, null, null, 'abcdef', 'abcdef');
  perform public.track_page_view('/second', null, null, null, null, null, 'abcdef', 'bbb');
end $$;
reset role;
do $$ begin
  assert (select count(distinct session) from public.page_views where visitor = 'abcdef') = 1, 'active session reused';
end $$;
update public.page_views set at = now() - interval '31 minutes' where visitor = 'abcdef';
set role service_role;
select public.track_page_view('/third', null, null, null, null, null, 'abcdef', 'ccc');
reset role;
do $$ begin
  assert (select path from public.page_views where visitor = 'abcdef' order by id limit 1) = '/test', 'query removed from stored path';
end $$;
set role service_role;
do $$ begin
  for i in 1..65 loop
    perform public.track_page_view('/cap', null, null, null, null, null, 'aabbcc', 'aabbcc');
  end loop;
end $$;
reset role;
do $$ begin
  assert (select count(*) from public.page_views where visitor = 'aabbcc') = 60, 'collector enforces visitor cap';
end $$;
insert into public.site_owners (user_id) values ('00000000-0000-0000-0000-00000000000b');
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$ declare summary jsonb; product jsonb; begin
  assert public.is_site_owner() is true, 'an owner is recognised';
  summary := public.analytics_summary(now() - interval '1 day', now() + interval '1 second', 'hour');
  product := public.product_metrics();
  assert (summary->>'visits')::int = 3, 'inactivity starts new session';
  assert abs((summary->>'bounce_rate')::numeric - 1.0/3) < 0.00001, 'bounce is a fraction';
  assert (summary->>'views')::int = 63, 'owner can read aggregate views';
  assert jsonb_typeof(summary->'series') = 'array', 'series has the expected shape';
  assert jsonb_typeof(product->'signups') = 'object', 'owner can read product metrics';
  begin
    perform 1 from public.site_owners;
    raise exception 'FAIL: owner read owner table directly';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- Alert preferences and targets are accessible only through caller-scoped RPCs.
insert into auth.users (id) values ('00000000-0000-0000-0000-0000000000aa'),
  ('00000000-0000-0000-0000-0000000000bb');
insert into auth.identities (user_id, provider, provider_id)
  values ('00000000-0000-0000-0000-0000000000aa', 'discord', '1003');
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000aa', false);
select public.add_alert_device(auth.uid(), 'https://fcm.googleapis.com/fcm/send/rls-a', 'key', 'auth', 'A phone');
do $$ begin
  assert jsonb_array_length(public.get_alert_settings(auth.uid())->'channels') = 2;
  assert jsonb_array_length(public.get_alert_settings(auth.uid())->'devices') = 1;
  begin
    perform public.add_alert_device(auth.uid(), 'https://fcm.googleapis.com.evil.example/test', 'k', 'a', 'bad');
    raise exception 'FAIL: accepted bad push host';
  exception when invalid_parameter_value then null; end;
end $$;
reset role;

set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000bb', false);
do $$ begin
  assert public.get_alert_settings(auth.uid())->'devices' = '[]'::jsonb, 'B sees none of A phones';
  begin
    perform 1 from public.alert_devices;
    raise exception 'FAIL: browser read another account target';
  exception when insufficient_privilege then null; end;
  begin
    update public.alert_settings set status = 'off';
    raise exception 'FAIL: browser modified settings directly';
  exception when insufficient_privilege then null; end;
  begin
    perform public.alert_discord_action('1003', 'stop');
    raise exception 'FAIL: browser invoked Discord service RPC';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

set role alert_sender;
do $$ declare rel record; begin
  for rel in select oid, relname from pg_class
    where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm', 'f')
  loop
    assert not has_table_privilege(current_user, rel.oid, 'SELECT'), rel.relname;
    assert not has_any_column_privilege(current_user, rel.oid, 'SELECT'), rel.relname;
  end loop;
  begin
    perform public.get_alert_settings('00000000-0000-0000-0000-0000000000aa');
    raise exception 'FAIL: sender called site RPC';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
