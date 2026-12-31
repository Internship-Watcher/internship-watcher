"""Classify newly inserted listings before committing a discovery run."""
from collections import defaultdict
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone

from psycopg import Connection

BOARD_SOURCES = {"ashby", "greenhouse", "lever", "oracle", "smartrecruiters", "workday"}


def source_prefix(job_id: str) -> str:
    parts = job_id.split(":", 2)
    return ":".join(parts[:2] if parts[0] in BOARD_SOURCES and len(parts) == 3 else parts[:1]) + ":"


def posted_at(job: Mapping) -> datetime | None:
    value = job.get("posted_at")
    if value is None:
        value = job.get("date_posted", job.get("posted_date"))
    try:
        if isinstance(value, datetime):
            stamp = value
        elif type(value) in (int, float):
            return datetime.fromtimestamp(value, tz=timezone.utc)
        elif isinstance(value, str):
            stamp = datetime.fromisoformat(value)
        else:
            return None
        return stamp if stamp.tzinfo is not None else stamp.replace(tzinfo=timezone.utc)
    except (ValueError, OSError, OverflowError):
        return None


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
