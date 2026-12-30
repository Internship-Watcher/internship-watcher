"""Daily retention checks and bounded deletions."""
from dataclasses import dataclass
from datetime import datetime, timezone
import os
import sys
import time
from typing import LiteralString

import psycopg
from psycopg import sql

TIME_BUDGET = 4.0
DELETE_TIME_BUDGET = 20.0
JOB_ATTEMPT_MS = 6_500
SAVE_LOCK_MS = 3_000
JOB_BATCH = 500
MAX_JOBS = 1_000
PAGE_BATCH = 5_000
MAX_BATCHES = 4
MAX_JOB_BATCHES = 6

_PROTECTED = """
referenced as (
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
)
"""
_CANDIDATES = "with " + _PROTECTED + r"""
, dated as materialized (
    select j.id, j.identity, j.company, j.title, j.closed_at, j.last_seen,
           j.closed_at <= %(now)s - interval '30 days' as old_closed
    from public.jobs j
), words as materialized (
    -- A closed copy can be what hides or merges an open one, so keep it while any open row
    -- could be the same job. These keys are looser than the feed view's own matching.
    select id, identity, closed_at, substring(lower(company) from '[[:alnum:]]+') as company_word,
           array(select distinct word from regexp_split_to_table(
                     replace(replace(lower(title), 'c++', 'cplusplus'), 'c#', 'csharp'), '[^[:alnum:]]+') word
                 where word not in ('', 'intern', 'internship', 'internships') order by word) as title_words,
           regexp_replace(lower(company), '[^a-z0-9]+', '', 'g') as company_key,
           regexp_replace(lower(title), '[^a-z0-9]+', '', 'g') as title_key
    from dated
), open_copies as (
    select identity from words where closed_at is not null and (
        identity in (select identity from words where closed_at is null)
        or (company_word, title_words) in (select company_word, title_words from words where closed_at is null)
        or (company_key, title_key) in (select company_key, title_key from words where closed_at is null)
    )
), eligible as (
    select d.id
    from dated d
    where d.old_closed and d.last_seen <= %(now)s
      and not exists (select from protected p where p.identity = d.identity)
      and not exists (select from open_copies c where c.identity = d.identity)
)
"""
_COUNT = _CANDIDATES + """
select count(*) from eligible
"""
_STAGE_JOBS = "create temporary table retention_job_batch on commit drop as " + _CANDIDATES + """
select id from eligible
order by hashtextextended(id, %(seed)s), id limit %(limit)s offset %(offset)s
"""
_DELETE_JOBS = "with " + _PROTECTED + """
, batch as (
    select j.id from pg_temp.retention_job_batch b join public.jobs j using (id)
    where not exists (select from protected p where p.identity = j.identity)
    for update of j skip locked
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
# public.feed_jobs projects all snapshot columns. Run the deployed definition
# into private tables so neither rebuild publishes a snapshot or records changes.
_BUILD_FEED = """
do $$
begin
    execute 'create temporary table {table} on commit drop as ' ||
            pg_get_viewdef('public.feed_jobs_snapshot'::regclass);
end;
$$;
"""
_FEED_DIFFERENCES = """
select count(*) from (
    (table pg_temp.retention_feed_before except all table pg_temp.retention_feed_after)
    union all
    (table pg_temp.retention_feed_after except all table pg_temp.retention_feed_before)
) differences
"""
_DELETE_VIEWS = """
delete from public.page_views where id in (
    select id from public.page_views where at < %(now)s - interval '13 months'
    order by at, id limit %(limit)s for update skip locked
)
"""


def _connect() -> psycopg.Connection:
    return psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=2, prepare_threshold=None)


def _limits(conn: psycopg.Connection, ms: int) -> None:
    conn.execute(sql.SQL("set local statement_timeout = {}; "
                         "set local lock_timeout = '100ms'; set local timezone = 'UTC'").format(
                             sql.Literal(f"{ms}ms")))


def _remaining_ms(deadline: float) -> int:
    return max(0, int((deadline - time.monotonic()) * 1000))


def _set_deadline(conn: psycopg.Connection, deadline: float) -> None:
    ms = _remaining_ms(deadline)
    if not ms:
        raise psycopg.errors.QueryCanceled("Retention time budget expired")
    _limits(conn, ms)


def _scalar_count(conn: psycopg.Connection, query: LiteralString) -> int:
    row = conn.execute(query).fetchone()
    assert row is not None
    return row[0]


def _count(conn: psycopg.Connection, now: datetime, ms: int) -> int:
    with conn.transaction():
        _limits(conn, ms)
        row = conn.execute(_COUNT, {"now": now}).fetchone()
        assert row is not None
        return row[0]


def preview(now: datetime) -> int:
    with _connect() as conn:
        return _count(conn, now, 1_200)


_SKIPPED = (psycopg.errors.LockNotAvailable, psycopg.errors.DeadlockDetected,
            psycopg.errors.QueryCanceled, psycopg.errors.ForeignKeyViolation)


def _delete_views(conn: psycopg.Connection, now: datetime, limit: int, ms: int) -> int | None:
    try:
        with conn.transaction():
            _limits(conn, ms)
            return conn.execute(_DELETE_VIEWS, {"now": now, "limit": limit}).rowcount
    except _SKIPPED as exc:
        print(f"Retention batch skipped ({type(exc).__name__}).", file=sys.stderr)
        return None


@dataclass(frozen=True)
class _JobBatch:
    selected: int
    deleted: int = 0
    undone: bool = False


class _FeedChanged(Exception):
    pass


def _delete_job_batch(conn: psycopg.Connection, now: datetime, limit: int, ms: int, *,
                      offset: int = 0) -> _JobBatch | None:
    deadline = time.monotonic() + ms / 1000
    save_started = None
    selected = deleted = 0
    try:
        with conn.transaction():
            conn.execute("set transaction isolation level read committed")
            conn.execute("set local idle_in_transaction_session_timeout = '3s'")
            _limits(conn, ms)
            # Freeze feed inputs and serialize with refresh_feed_snapshot().
            # The jobs table lock allows the row-share locks used by save FKs.
            conn.execute("lock table public.jobs in share row exclusive mode nowait")
            conn.execute("do $$ begin perform 1 from public.feed_change_state where id for update nowait; end; $$")
            _set_deadline(conn, deadline)
            conn.execute(_STAGE_JOBS, {"now": now, "limit": limit, "offset": offset,
                                      "seed": now.astimezone(timezone.utc).date().toordinal()})
            selected = _scalar_count(conn, "select count(*) from pg_temp.retention_job_batch")
            if not selected:
                return _JobBatch(0)
            _set_deadline(conn, deadline)
            conn.execute(_BUILD_FEED.format(table="retention_feed_before"))

            # Saves can finish while staging and building the baseline. Check
            # references again with fresh visibility after taking these locks.
            save_started = time.monotonic()
            lock_deadline = min(deadline, save_started + SAVE_LOCK_MS / 1000)
            _set_deadline(conn, lock_deadline)
            conn.execute("""lock table public.user_jobs, public.user_job_events,
                            public.notifications, public.recommendation_dismissals in share mode nowait""")
            _set_deadline(conn, lock_deadline)
            deleted = _scalar_count(conn, _DELETE_JOBS)
            if deleted:
                _set_deadline(conn, lock_deadline)
                conn.execute(_BUILD_FEED.format(table="retention_feed_after"))
                _set_deadline(conn, lock_deadline)
                if _scalar_count(conn, _FEED_DIFFERENCES):
                    raise _FeedChanged
            return _JobBatch(selected, deleted)
    except _FeedChanged:
        return _JobBatch(selected, undone=True)
    except _SKIPPED as exc:
        print(f"Retention batch skipped ({type(exc).__name__}).", file=sys.stderr)
        return _JobBatch(selected, undone=True) if deleted else None
    finally:
        if save_started is not None:
            held_ms = (time.monotonic() - save_started) * 1000
            print(f"Retention save lock window (including acquire/release): {held_ms:.0f} ms.")


def _print_count(count: int) -> None:
    print(f"Job retention candidates: {count} closed for at least 30 days.")


def run_daily(now: datetime, *, delete_jobs: bool = False, batch_size: int | None = None) -> bool:
    now = now.astimezone(timezone.utc)
    if not 9 <= now.hour < 12:
        return False
    deadline = time.monotonic() + (DELETE_TIME_BUDGET if delete_jobs else TIME_BUDGET)
    claimed = False
    try:
        with _connect() as conn:
            with conn.transaction():
                _limits(conn, 500)
                day = now.date().isoformat()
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
            candidates = None
            if ms := _remaining_ms(deadline):
                try:
                    candidates = _count(conn, now, min(2_500 if delete_jobs else 1_200, ms))
                    _print_count(candidates)
                except psycopg.Error as exc:
                    print(f"Job retention count unavailable ({type(exc).__name__}).", file=sys.stderr)
            pages = jobs = undone = 0
            page_limit = min(batch_size or PAGE_BATCH, PAGE_BATCH)
            for _ in range(MAX_BATCHES):
                if not (ms := _remaining_ms(deadline)):
                    break
                count = _delete_views(conn, now, page_limit, min(750, ms))
                pages += count or 0
                if count != page_limit:
                    break

            if delete_jobs and candidates != 0:
                cap = limit = min(batch_size or JOB_BATCH, JOB_BATCH)
                offset = 0
                for _ in range(MAX_JOB_BATCHES):
                    if jobs >= MAX_JOBS or not (ms := _remaining_ms(deadline)):
                        break
                    limit = min(limit, MAX_JOBS - jobs)
                    result = _delete_job_batch(conn, now, limit, min(JOB_ATTEMPT_MS, ms), offset=offset)
                    if result is None:
                        offset += limit
                    elif not result.selected:
                        break
                    elif result.undone:
                        undone += 1
                        if result.selected > 1:
                            limit = result.selected // 2
                        else:
                            offset += 1
                            limit = cap
                    else:
                        jobs += result.deleted
                        if result.selected < limit:
                            break
                        limit = cap
            print(f"Retention deleted {jobs} jobs and {pages} page views and undid {undone} job batches.")
    except Exception as exc:
        print(f"Daily retention unavailable ({type(exc).__name__}).", file=sys.stderr)
    return claimed


if __name__ == "__main__":
    try:
        _print_count(preview(datetime.now(timezone.utc)))
    except (psycopg.Error, OSError, KeyError) as exc:
        sys.exit(f"Job retention count unavailable ({type(exc).__name__}).")
