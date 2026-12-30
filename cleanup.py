"""Daily retention checks and bounded deletions."""
from datetime import date, datetime, timezone
import os
import sys
import time

import psycopg

from job_utils import SEASON_STARTS, SEASON_TERM_PATTERN, TITLE_SEASON_PATTERN

TIME_BUDGET = 4.0
JOB_BATCH = 250
PAGE_BATCH = 5_000
MAX_BATCHES = 4

# PostgreSQL uses \y for the title pattern's word boundary.
_CANDIDATES = r"""
with calendar as (
    select * from unnest(%(seasons)s::text[], %(starts)s::date[]) as c(season, start_on)
), referenced as (
    select j.identity from public.jobs j join (
        select job_id from public.user_jobs union select job_id from public.user_job_events
        union select job_id from public.notifications
    ) r on r.job_id = j.id
    union select identity from public.recommendation_dismissals
), protected as (
    select identity from referenced
    union
    select unnest(f.member_identities)
    from referenced r join public.feed_jobs_snapshot f on f.member_identities @> array[r.identity]
), dated as materialized (
    select j.id, j.identity, j.company, j.title, j.closed_at, j.last_seen,
           j.source in ('greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters') as board,
           j.closed_at <= %(now)s - interval '14 days' as old_closed,
           season.past as past_season
    from public.jobs j
    cross join lateral (
        select bool_and(y < %(year)s or (y = %(year)s and c.start_on <= %(day)s)) as past
        from (
            select lower(coalesce(m[1], m[4])) as name, coalesce(m[2], m[3])::int as y
            from regexp_matches(j.title, %(title_pattern)s, 'gi') m
            union all
            select lower(m[1]), m[2]::int
            from unnest(j.terms) t cross join lateral regexp_matches(t, %(term_pattern)s, 'i') m
        ) named join calendar c on c.season = replace(named.name, 'autumn', 'fall')
    ) season
), words as materialized (
    select id, identity, closed_at, substring(lower(company) from '[[:alnum:]]+') as company_word,
           array(select distinct word from regexp_split_to_table(lower(title), '[^[:alnum:]]+') word
                 where word not in ('', 'intern', 'internship', 'internships') order by word) as title_words
    from dated
    where (not board and closed_at is null) or (board and closed_at is not null and (past_season or old_closed))
), open_copies as (
    select id from words where closed_at is not null and (
        identity in (select identity from words where closed_at is null)
        or (company_word, title_words) in (select company_word, title_words from words where closed_at is null)
    )
), eligible as (
    select d.id, d.past_season, d.old_closed
    from dated d
    where (d.past_season or d.old_closed) and d.last_seen <= %(now)s
      and not exists (select from protected p where p.identity = d.identity)
      and not exists (select from open_copies c where c.id = d.id)
)
"""
_COUNT = _CANDIDATES + """
select count(*) filter (where past_season), count(*) filter (where old_closed) from eligible
"""
_DELETE_JOBS = _CANDIDATES + """
, batch as (
    select j.id from eligible join public.jobs j using (id)
    order by j.id limit %(limit)s offset %(offset)s for update of j skip locked
), deleted as (
    delete from public.jobs j using batch where j.id = batch.id returning j.id
), timers as (
    select s.name, array_agg(d.id) as ids
    from deleted d join public.state_docs s on s.name in (
        'missing-feed:' || split_part(d.id, ':', 1),
        'missing-board:' || split_part(d.id, ':', 1) || ':' || split_part(d.id, ':', 2))
    where s.value->'missing' ? d.id group by s.name
), cleared as (
    update public.state_docs s
    set value = jsonb_set(s.value, '{missing}', (s.value->'missing') - timers.ids), updated_at = now()
    from timers where s.name = timers.name
)
select count(*) from deleted
"""
_DELETE_VIEWS = """
delete from public.page_views where id in (
    select id from public.page_views where at < %(now)s - interval '13 months'
    order by at, id limit %(limit)s for update skip locked
)
"""


def _connect() -> psycopg.Connection:
    return psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=2, prepare_threshold=None)


def _params(now: datetime) -> dict[str, date | datetime | int | str | list[str] | list[date]]:
    day = now.astimezone(timezone.utc).date()
    return {"now": now, "day": day, "year": day.year, "seasons": list(SEASON_STARTS),
            "starts": [day.replace(month=month, day=start) for month, start in SEASON_STARTS.values()],
            "title_pattern": TITLE_SEASON_PATTERN.replace(r"\b", r"\y"), "term_pattern": SEASON_TERM_PATTERN}


def _limits(conn: psycopg.Connection, ms: int) -> None:
    conn.execute("select set_config('statement_timeout', %s, true), "
                 "set_config('lock_timeout', '100ms', true), set_config('TimeZone', 'UTC', true)", (f"{ms}ms",))


def _counts(conn: psycopg.Connection, now: datetime, ms: int) -> tuple[int, int]:
    with conn.transaction():
        _limits(conn, ms)
        row = conn.execute(_COUNT, _params(now)).fetchone()
        assert row is not None
        return row[0], row[1]


def preview(now: datetime) -> tuple[int, int]:
    with _connect() as conn:
        return _counts(conn, now, 1_200)


def _delete(conn: psycopg.Connection, now: datetime, limit: int, ms: int, *,
            jobs: bool, offset: int = 0) -> int | None:
    try:
        with conn.transaction():
            _limits(conn, ms)
            if not jobs:
                return conn.execute(_DELETE_VIEWS, {"now": now, "limit": limit}).rowcount
            # Freeze concurrent saves and copy changes before taking the DELETE snapshot.
            conn.execute("lock table public.jobs in share row exclusive mode nowait")
            conn.execute("""lock table public.user_jobs, public.user_job_events,
                            public.notifications, public.recommendation_dismissals in share mode nowait""")
            row = conn.execute(_DELETE_JOBS, {**_params(now), "limit": limit, "offset": offset}).fetchone()
            assert row is not None
            return row[0]
    except (psycopg.errors.LockNotAvailable, psycopg.errors.DeadlockDetected,
            psycopg.errors.QueryCanceled, psycopg.errors.ForeignKeyViolation) as exc:
        print(f"Retention batch skipped ({type(exc).__name__}).", file=sys.stderr)
        return None


def _print_counts(counts: tuple[int, int]) -> None:
    print(f"Job retention candidates: {counts[0]} past-season, {counts[1]} closed for at least 14 days.")


def run_daily(now: datetime, *, delete_jobs: bool = False, batch_size: int | None = None) -> bool:
    deadline = time.monotonic() + TIME_BUDGET

    def remaining_ms() -> int:
        return max(0, int((deadline - time.monotonic()) * 1000))

    claimed = False
    try:
        with _connect() as conn:
            with conn.transaction():
                _limits(conn, 500)
                day = now.astimezone(timezone.utc).date().isoformat()
                claimed = conn.execute("""
                    insert into public.state_docs as checkpoint (name, kind, value)
                    select 'cleanup-day', 'value', to_jsonb(%s::text)
                    where not exists (select from public.state_docs
                                      where name = 'cleanup-day' and value >= to_jsonb(%s::text))
                    on conflict (name) do update set value = excluded.value, updated_at = now()
                    where checkpoint.value < excluded.value returning 1
                """, (day, day)).fetchone() is not None
            if not claimed:
                return False
            counts = (0, 0)
            if ms := remaining_ms():
                try:
                    counts = _counts(conn, now, min(1_200, ms))
                    _print_counts(counts)
                except psycopg.Error as exc:
                    print(f"Job retention count unavailable ({type(exc).__name__}).", file=sys.stderr)
            totals = {False: 0, True: 0}
            for jobs, cap in ((False, PAGE_BATCH), (True, JOB_BATCH)):
                if jobs and not (delete_jobs and any(counts)):
                    break
                limit = min(batch_size or cap, cap)
                offset = 0
                for _ in range(MAX_BATCHES):
                    if not (ms := remaining_ms()):
                        break
                    count = _delete(conn, now, limit, min(750, ms), jobs=jobs, offset=offset)
                    if jobs and count is None:
                        offset += limit
                    else:
                        totals[jobs] += count or 0
                        if count != limit:
                            break
            print(f"Retention deleted {totals[True]} jobs and {totals[False]} page views.")
    except Exception as exc:
        print(f"Daily retention unavailable ({type(exc).__name__}).", file=sys.stderr)
    return claimed


if __name__ == "__main__":
    try:
        _print_counts(preview(datetime.now(timezone.utc)))
    except (psycopg.Error, OSError, KeyError) as exc:
        sys.exit(f"Job retention count unavailable ({type(exc).__name__}).")
