-- Reviewer: on an empty disposable DB with all migrations applied, run
-- psql "$TEST_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f scripts/benchmark_feed_changes.sql
-- The fixture and publications are rolled back.
begin;
set local client_min_messages = notice;

do $$
begin
  if exists (select from public.jobs) then
    raise exception 'Use an empty, disposable migrated database for this benchmark';
  end if;
end
$$;

insert into public.jobs (id, identity, company, title, location, url, source, terms, first_seen, last_seen)
select 'feed-bench:' || i, 'feed-bench:' || i, 'Bench Company ' || (i % 240),
       'Software Engineer Intern ' || i, 'Remote', 'https://example.test/jobs/' || i,
       (array['greenhouse', 'lever', 'workday', 'simplify', 'jobright'])[1 + i % 5], array['Summer 2027'],
       now() - interval '60 days',
       now() - case when i <= 7100 then interval '12 hours' else interval '55 days' end
  from generate_series(1, 11000) n(i);
analyze public.jobs;

-- Warm both paths and populate the version index before timing steady-state refreshes.
select public.refresh_feed_snapshot();

create temporary table feed_benchmark (path text, elapsed_ms double precision);
do $$
declare
  trial integer;
  started timestamptz;
begin
  for trial in 1..7 loop
    -- Exercise the normal refresh churn without charging the fixture UPDATE to either path.
    update public.jobs set last_seen = last_seen + interval '1 minute',
      title = case when id in ('feed-bench:1', 'feed-bench:2') then title || '!' else title end;
    started := clock_timestamp();
    refresh materialized view concurrently public.feed_jobs_snapshot;
    insert into feed_benchmark values ('before', extract(epoch from clock_timestamp() - started) * 1000);

    update public.jobs set last_seen = last_seen + interval '1 minute',
      title = case when id in ('feed-bench:1', 'feed-bench:2') then title || '!' else title end;
    started := clock_timestamp();
    perform public.refresh_feed_snapshot();
    insert into feed_benchmark values ('after', extract(epoch from clock_timestamp() - started) * 1000);
  end loop;
end
$$;

select path, count(*) as trials, round(min(elapsed_ms)::numeric, 1) as min_ms,
       round(percentile_cont(0.5) within group (order by elapsed_ms)::numeric, 1) as median_ms,
       round(max(elapsed_ms)::numeric, 1) as max_ms
  from feed_benchmark group by path order by path desc;
select count(*) as version_rows, pg_total_relation_size('public.feed_change_rows') as version_bytes
  from public.feed_change_rows;
rollback;
