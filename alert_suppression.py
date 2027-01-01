"""Classify newly inserted listings before committing a discovery run."""
from collections import defaultdict
from collections.abc import Mapping
from datetime import datetime, timedelta
import logging

import psycopg
from psycopg import Connection
from psycopg.types.json import Jsonb

from job_utils import posted_at as posted_at

RETRY_DOC = "alert-retry"
# Alerts look back an hour for new jobs, so a later release would be missed anyway.
RETRY_WINDOW = timedelta(hours=1)
BOARD_SOURCES = {"ashby", "greenhouse", "lever", "oracle", "smartrecruiters", "workday"}


def source_prefix(job_id: str) -> str:
    parts = job_id.split(":", 2)
    return ":".join(parts[:2] if parts[0] in BOARD_SOURCES and len(parts) == 3 else parts[:1]) + ":"


def release_candidates(inserted: Mapping[str, datetime | None], now: datetime) -> dict[str, list[str]]:
    groups = defaultdict(list)
    for job_id in inserted:
        groups[source_prefix(job_id)].append(job_id)
    cutoff = now - timedelta(hours=72)
    return {
        prefix: fresh
        for prefix, ids in groups.items()
        if len(ids) <= 150
        and (fresh := [job_id for job_id in ids
                       if (posted := inserted[job_id]) is None or posted >= cutoff])
    }


def release_new_jobs(conn: Connection, inserted: Mapping[str, datetime | None], now: datetime) -> None:
    candidates = release_candidates(inserted, now)
    if not candidates:
        return
    # A C-collated range on the ID index covers one board or feed, including closed
    # jobs. Exclude the entire run's inserts, including old postings and bursts.
    prefixes = list(candidates)
    conn.execute("""
        with established as materialized (
          select prefix from unnest(%s::text[]) as sources(prefix)
          where exists (
            select 1 from public.jobs
            where id collate "C" >= prefix and id collate "C" < left(prefix, -1) || ';'
              and id <> all(%s::text[])
          ) or exists (
            -- A campus board can be scanned for months before its first posting. An empty
            -- placeholder checkpoint does not count: it can predate the first scan.
            select 1 from public.state_docs
            where name = 'missing-board:' || left(prefix, -1) and value ? 'checked_at'
          )
        )
        update public.jobs j set alert_suppressed = false
        from unnest(%s::text[], %s::text[]) as fresh(id, prefix)
        join established using (prefix)
        where j.id = fresh.id
    """, (prefixes, list(inserted),
          [job_id for ids in candidates.values() for job_id in ids],
          [prefix for prefix, ids in candidates.items() for _ in ids]))


def classify_new_jobs(conn: Connection, inserted: Mapping[str, datetime | None], now: datetime) -> None:
    """Release this run's new jobs for alerts, with any left over from a run where this step failed.

    A failure must not stop the jobs themselves from being saved. The next run sees them as
    existing jobs, so their IDs are kept for it.
    """
    row = conn.execute("select value from public.state_docs where name = %s", (RETRY_DOC,)).fetchone()
    started = now
    if row:
        failed_at = datetime.fromisoformat(row[0]["at"])
        if now - failed_at < RETRY_WINDOW:
            started = failed_at
            inserted = {job_id: posted and datetime.fromisoformat(posted)
                        for job_id, posted in row[0]["jobs"].items()} | dict(inserted)
    if not row and not inserted:
        return
    try:
        with conn.transaction():
            release_new_jobs(conn, inserted, now)
            conn.execute("delete from public.state_docs where name = %s", (RETRY_DOC,))
    except psycopg.Error as exc:
        if conn.info.transaction_status != psycopg.pq.TransactionStatus.INTRANS:
            raise
        conn.execute("""insert into public.state_docs (name, kind, value) values (%s, 'value', %s)
                        on conflict (name) do update set value = excluded.value, updated_at = now()""",
                     (RETRY_DOC, Jsonb({"at": started.isoformat(), "jobs": {
                         job_id: posted and posted.isoformat() for job_id, posted in inserted.items()}})))
        logging.getLogger(__name__).warning(
            "Alert classification failed; the next run retries it (%s)", type(exc).__name__
        )
