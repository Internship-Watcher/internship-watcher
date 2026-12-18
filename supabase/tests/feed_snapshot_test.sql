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

rollback;
