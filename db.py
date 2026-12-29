"""Database writes for discovered jobs and the repository default company list."""
from collections.abc import Set
from contextlib import nullcontext
import os
from datetime import datetime, timezone
from typing import Any

import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb

from job_utils import job_identity
from project_config import DEFAULT_JOBRIGHT_MISSING_GRACE_DAYS, default_top_names
from source_health import JOB_SOURCE_GROUPS, source_job_counts


def connect():
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError("DATABASE_URL is not set")
    return psycopg.connect(url, prepare_threshold=None, connect_timeout=20)


def _timestamp(value) -> Any:
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, tz=timezone.utc)
    return value


def refresh_feed_snapshot():
    with connect() as conn:
        conn.execute("select public.refresh_feed_snapshot()")


def sync_default_top_companies(cfg):
    # "top": false wins over company_keywords: such companies are collected, not default-top.
    names = default_top_names(cfg)
    with connect() as conn:
        conn.execute("delete from public.default_top_companies")
        if names:
            conn.cursor().executemany(
                "insert into public.default_top_companies (name) values (%s)",
                [(name,) for name in names],
            )


def load_known_job_ids(ids):
    """Check existing IDs, including closed rows, in one indexed lookup."""
    if not ids:
        return set()
    with connect() as conn:
        return {job_id for job_id, in conn.execute(
            "select id from public.jobs where id = any(%s::text[])", (sorted(ids),))}


def _ensure_board_checkpoints(conn, keys):
    conn.execute("""insert into public.state_docs (name, kind, value)
                    select name, 'value', '{}'::jsonb
                    from unnest(%s::text[]) as names(name) order by name
                    on conflict do nothing""", (keys,))


def upsert_jobs(jobs, now, *, conn=None, workday_checked_at=None):
    """Upsert in batches and return new IDs. The caller owns a supplied connection."""
    now = _timestamp(now)
    rows_by_id = {}
    workday_returns = {}
    for job in jobs:
        job_id = job["id"]
        if job_id.startswith("workday:"):
            key = "missing-board:" + ":".join(job_id.split(":", 2)[:2])
            workday_returns.setdefault(key, []).append(job_id)
        # Configured boards and aggregate feeds can overlap; the last copy is authoritative.
        rows_by_id[job_id] = (
            job_id,
            job_identity(job),
            job.get("company") or "",
            job.get("title") or "",
            job.get("location") or "",
            job.get("url") or "",
            list(job.get("terms") or []),
            job.get("source") or job_id.split(":", 1)[0],
            job.get("category"),
            now,
            now,
        )
    rows = list(rows_by_id.values())
    if not rows:
        return set()

    batch_size = 1000
    row_placeholders = sql.SQL("({})").format(
        sql.SQL(", ").join(sql.Placeholder() for _ in rows[0])
    )
    statement = sql.SQL("""insert into public.jobs
        (id, identity, company, title, location, url, terms, source, category, first_seen, last_seen)
        values {values}
        on conflict (id) do update set
          identity = excluded.identity,
          company = excluded.company,
          title = excluded.title,
          location = excluded.location,
          url = excluded.url,
          terms = excluded.terms,
          source = excluded.source,
          category = excluded.category,
          last_seen = greatest(public.jobs.last_seen, excluded.last_seen),
          closed_at = null
        where (public.jobs.closed_at is null or public.jobs.closed_at <=
               coalesce(case when excluded.source = 'workday' then %s::timestamptz end, excluded.last_seen))
          and (public.jobs.identity is distinct from excluded.identity
           or public.jobs.company is distinct from excluded.company
           or public.jobs.title is distinct from excluded.title
           or public.jobs.location is distinct from excluded.location
           or public.jobs.url is distinct from excluded.url
           or public.jobs.terms is distinct from excluded.terms
           or public.jobs.source is distinct from excluded.source
           or public.jobs.category is distinct from excluded.category
           or public.jobs.closed_at is not null
           or public.jobs.last_seen <= excluded.last_seen - interval '1 hour')
        returning id, (xmax = 0) as inserted""")
    inserted_ids = set()
    with (connect() if conn is None else nullcontext(conn)) as conn:
        if workday_returns:
            # Lock checkpoints before jobs, in the same order as close_missing_jobs.
            keys = sorted(workday_returns)
            _ensure_board_checkpoints(conn, keys)
            conn.execute("""select name from public.state_docs where name = any(%s::text[])
                            order by name for update""", (keys,))
            # An unchanged listing may not write last_seen inside the hourly window.
            observed = _timestamp(workday_checked_at) if workday_checked_at is not None else now
            conn.execute("""update public.state_docs as state
                            set value = jsonb_set(state.value, '{missing}', (state.value->'missing') - returning_jobs.ids),
                                updated_at = now()
                            from jsonb_to_recordset(%s::jsonb) as returning_jobs(name text, ids text[])
                            where state.name = returning_jobs.name
                              and state.value->'missing' ?| returning_jobs.ids
                              and (state.value->>'checked_at')::double precision <
                                  case when state.value->>'laptop' = 'true'
                                       then %s::double precision else %s::double precision end""",
                         (Jsonb([{"name": key, "ids": ids} for key, ids in workday_returns.items()]),
                          observed.timestamp(), now.timestamp()))
        for start in range(0, len(rows), batch_size):
            batch = rows[start:start + batch_size]
            values_sql = sql.SQL(", ").join(row_placeholders for _ in batch)
            query = statement.format(values=values_sql)
            params = [value for row in batch for value in row]
            params.append(_timestamp(workday_checked_at))
            returned = conn.execute(query, params).fetchall()
            inserted_ids.update(job_id for job_id, inserted in returned if inserted)
    return inserted_ids


def _refresh_live_jobs(conn, source, ids, checked_at):
    if not ids:
        return
    return conn.execute("""update public.jobs set last_seen = %s
                            where source = %s and id = any(%s::text[])
                              and closed_at is null and last_seen < %s
                            returning id""", (checked_at, source, sorted(ids), checked_at))


def close_missing_jobs(board_sources_ok, seen_ids, now, *, workday_checked_at=None,
                       workday_present_ids=(), workday_live_ids=(), empty_board_sources=(), live_eligible_ids=None):
    """Apply board observations, with a longer grace period for entirely empty boards."""
    complete = set(board_sources_ok)
    # Capped listings and live probes are evidence of presence only.
    workday_present = {}
    for job_id in set(workday_present_ids).union(workday_live_ids):
        source = job_id.split(":", 2)[:2]
        workday_present.setdefault(":".join(source), set()).add(job_id)
    sources = sorted(complete | workday_present.keys())
    if not sources:
        return
    now = _timestamp(now)
    laptop_sources = {source for source in sources if source.startswith("workday:")
                      and workday_checked_at is not None}
    stamps = {source: (_timestamp(workday_checked_at) if source in laptop_sources else now).timestamp()
              for source in sources}
    present = set(seen_ids)
    keys = [f"missing-board:{source}" for source in sources]
    with connect() as conn:
        # Both insertion and locking follow the same order in every scan.
        _ensure_board_checkpoints(conn, keys)
        states = dict(conn.execute(
            """select name, value from public.state_docs
               where name = any(%s::text[]) order by name for update""", (keys,)))
        if workday_live_ids and workday_checked_at is not None:
            refresh = set(workday_live_ids)
            if live_eligible_ids is not None:
                refresh.intersection_update(live_eligible_ids)
            _refresh_live_jobs(conn, "workday", refresh, _timestamp(workday_checked_at))
        current = [source for source in sources
                   if states[f"missing-board:{source}"].get("checked_at", 0) < stamps[source]]
        previous = {source: {} for source in current if source in complete}
        if previous:
            for source, job_id, last_seen in conn.execute(
                """select boards.source, job.id, job.last_seen
                   from unnest(%s::text[]) as boards(source)
                   join public.jobs as job
                     on left(job.id, length(boards.source) + 1) = boards.source || ':'
                   where job.closed_at is null""", (list(previous),)):
                previous[source][job_id] = last_seen
        updates = []
        close = set()
        close_laptop = {}
        for source in current:
            key = f"missing-board:{source}"
            stamp = stamps[source]
            laptop = source in laptop_sources
            # Legacy checkpoints used the runner clock and cannot establish laptop absence.
            prior_state = states[key] if states[key].get("laptop", False) == laptop else {}
            prior = prior_state.get("missing", {})
            empty_since = prior_state.get("empty_since")
            confirmed_present = workday_present.get(source, set())
            if source in complete:
                if source in empty_board_sources and previous[source]:
                    if empty_since is None:
                        empty_since = stamp
                else:
                    empty_since = None
                can_close = empty_since is None or stamp - empty_since >= EMPTY_BOARD_GRACE_SECONDS
                pending = {}
                for job_id in previous[source].keys() - present - confirmed_present:
                    last_seen = previous[source][job_id]
                    if laptop:
                        # Keep the runner sighting with this timer so capped scans of other
                        # IDs cannot hide an upsert that committed before a checkpoint failed.
                        absence = prior.get(job_id)
                        sighting = last_seen.timestamp()
                        if not isinstance(absence, dict) or absence.get("last_seen") != sighting:
                            absence = {"since": stamp, "last_seen": sighting}
                        if can_close and stamp - absence["since"] >= MISSING_GRACE_SECONDS:
                            close_laptop[job_id] = last_seen
                        else:
                            pending[job_id] = absence
                        continue
                    since = prior.get(job_id, stamp)
                    if last_seen.timestamp() > since:
                        since = stamp
                    if can_close and stamp - since >= MISSING_GRACE_SECONDS:
                        close.add(job_id)
                    else:
                        pending[job_id] = since
            else:
                pending = {job_id: since for job_id, since in prior.items() if job_id not in confirmed_present}
            value = {"checked_at": stamp, "missing": pending}
            if empty_since is not None:
                value["empty_since"] = empty_since
            if laptop:
                value["laptop"] = True
            updates.append({"name": key, "value": value})
        if close:
            conn.execute("""update public.jobs set closed_at = %s
                            where id = any(%s::text[]) and closed_at is null
                              and last_seen <= %s""", (now, list(close), now))
        if close_laptop:
            conn.execute("""update public.jobs as job set closed_at = %s
                            from unnest(%s::text[], %s::timestamptz[]) as sightings(id, last_seen)
                            where job.id = sightings.id and job.closed_at is null
                              and job.last_seen = sightings.last_seen""",
                         (_timestamp(workday_checked_at), list(close_laptop), list(close_laptop.values())))
        if updates:
            conn.execute("""update public.state_docs as state
                            set value = changes.value, updated_at = now()
                            from jsonb_to_recordset(%s::jsonb) as changes(name text, value jsonb)
                            where state.name = changes.name""", (Jsonb(updates),))


def close_confirmed_workday_jobs(removed_ids, seen_ids, now, checked_at):
    """Close only explicitly removed IDs, never a whole capped board.

    A newer sighting/reopening or a listing in this snapshot wins over a probe.
    checked_at is the start of the laptop scan, not the pipeline read time.
    """
    ids = sorted(set(removed_ids) - set(seen_ids))
    if not ids or checked_at is None:
        return
    with connect() as conn:
        conn.execute(
            """update public.jobs set closed_at = %s
               where id = any(%s::text[]) and id like 'workday:%%'
                 and closed_at is null and last_seen < %s""",
            (_timestamp(checked_at), ids, _timestamp(checked_at)),
        )


# A feed must retain at least this fraction of its previously open jobs.
MIN_FEED_RETAINED_FRACTION = 0.5
FEEDS_SUPPORTING_CLOSURE = frozenset({"simplify", "vanshb03", "jobright"})


MISSING_GRACE_SECONDS = 24 * 60 * 60
# Give the 72-hour direct-board quiet alert a day before closing jobs.
EMPTY_BOARD_GRACE_SECONDS = 96 * 60 * 60


def close_confirmed_jobright_jobs(checks, seen_ids, now, checked_at, *, conn):
    """Close confirmed page removals after a day of checkpointed feed absence."""
    removed = [job_id for job_id, status in checks.items() if status == "removed" and job_id not in seen_ids]
    if removed and checked_at is not None:
        now = _timestamp(now)
        conn.execute(
            """update public.jobs as job set closed_at = %s
               where job.source = 'jobright' and job.id = any(%s::text[])
                 and job.closed_at is null and job.last_seen < %s
                 and exists (
                   select 1 from public.state_docs as state
                   where state.name = 'missing-feed:jobright'
                     and case when jsonb_typeof(state.value->'missing'->job.id) = 'number'
                              then (state.value->'missing'->>job.id)::double precision <= %s
                              else false end
                 )""",
            (now, removed, checked_at, now.timestamp() - MISSING_GRACE_SECONDS),
        )


def close_missing_feed_jobs(feed_seen_ids, now, feed_inactive_ids=None,
                            jobright_missing_grace_days=DEFAULT_JOBRIGHT_MISSING_GRACE_DAYS,
                            title_excluded_ids=None, *, jobright_live_ids: Set[str] = frozenset(),
                            jobright_checked_at=None, conn=None, eligible_ids=None, live_eligible_ids=None):
    """Close removals and confirmed absences. The caller owns a supplied connection."""
    sources = FEEDS_SUPPORTING_CLOSURE.intersection(feed_seen_ids)
    checked_at = _timestamp(jobright_checked_at)
    live_stamp = checked_at.timestamp() if checked_at is not None else 0  # only used for live IDs
    if jobright_live_ids and checked_at is not None:
        sources = sources | {"jobright"}
    if not sources:
        return
    now = _timestamp(now)
    stamp = now.timestamp()
    with (connect() if conn is None else nullcontext(conn)) as conn:
        for source in sorted(sources):
            present = feed_seen_ids.get(source, set())
            inactive = (feed_inactive_ids or {}).get(source, set())
            live = jobright_live_ids if source == "jobright" and checked_at is not None else frozenset()
            if not present and not inactive and not live:
                continue
            # One private checkpoint per feed. Lock it so status changes and the
            # first-missing times commit together, including across runner restarts.
            key = f"missing-feed:{source}"
            conn.execute("""insert into public.state_docs (name, kind, value)
                            values (%s, 'value', '{}') on conflict do nothing""", (key,))
            row = conn.execute("select value from public.state_docs where name = %s for update",
                               (key,)).fetchone()
            assert row is not None  # inserted just above
            state, = row
            prior = state.get("missing", {})
            if live:
                prior = prior.copy()
                refresh = live if live_eligible_ids is None else live & live_eligible_ids
                _refresh_live_jobs(conn, source, refresh, checked_at)
                for job_id in prior.keys() & live:
                    # Keep the ID eligible for laptop rechecks once a day has passed.
                    prior[job_id] = max(prior[job_id], live_stamp)
            if state.get("checked_at", 0) >= stamp or not (present or inactive):
                if prior != state.get("missing", {}):
                    conn.execute("""update public.state_docs set value = %s, updated_at = now()
                                    where name = %s""", (Jsonb({**state, "missing": prior}), key))
                continue
            previous = dict(conn.execute(
                """select id, last_seen from public.jobs where source = %s
                   and closed_at is null and id like %s""", (source, source + ':%')))
            if source != "jobright" and len(previous.keys() & (present | inactive)) < len(previous) * MIN_FEED_RETAINED_FRACTION:
                continue

            present = present - (title_excluded_ids or {}).get(source, set())
            refresh = present if eligible_ids is None else present & eligible_ids.get(source, set())
            if refresh:
                conn.execute("""update public.jobs set last_seen = %s
                                where source = %s and id = any(%s::text[])
                                  and closed_at is null
                                  and last_seen <= %s - interval '1 hour'""",
                             (now, source, list(refresh), now))
            grace = jobright_missing_grace_days * 86400 if source == "jobright" else MISSING_GRACE_SECONDS
            pending = {}
            close = []
            for job_id in previous.keys() - present:
                since = prior.get(job_id, stamp)
                if previous[job_id].timestamp() > since:
                    since = stamp  # seen again since the previous absence
                if job_id in live:
                    since = max(since, live_stamp)
                if job_id not in live and (job_id in inactive or stamp - since >= grace):
                    close.append(job_id)
                else:
                    pending[job_id] = since
            if close:
                conn.execute("""update public.jobs set closed_at = %s
                                where source = %s and id = any(%s::text[])
                                  and closed_at is null and last_seen <= %s""",
                             (now, source, close, now))
            conn.execute("""update public.state_docs set value = %s, updated_at = now()
                            where name = %s""",
                         (Jsonb({"checked_at": stamp, "missing": pending}), key))


# The website's public window (see site/src/lib/feed-selection.ts).
SITE_WINDOW_DAYS = 45
OPEN_JOBS_BY_SOURCE_SQL = """select coalesce(jsonb_object_agg(source, n), '{}'::jsonb)
                            from (select source, count(*) as n from public.feed_jobs
                                  where last_seen >= %s - make_interval(days => %s)
                                  group by source) as counts"""


def _open_jobs_by_source(value):
    counts = source_job_counts(value)
    if counts is None:
        raise ValueError("Invalid job counts")  # reported as unknown, never as zero
    return dict.fromkeys(JOB_SOURCE_GROUPS, 0) | counts


def read_data_summary(now):
    """Read job-data numbers for the alert Worker. Failed reads are unknown.

    - open_jobs: visible feed groups last seen within the site's window;
    - newest_first_seen: max(jobs.first_seen), read from jobs_first_seen_idx;
    - postings_snapshot_at: the one posting_snapshot row's generated_ms, in seconds.
    - open_jobs_by_source: the same visible feed groups, counted by source.
    Never raises: these checks must not fail a pipeline run.
    """
    summary: dict[str, Any] = {"open_jobs": None, "newest_first_seen": None, "postings_snapshot_at": None}
    reads = {
        "open_jobs": ("""select count(*) from public.feed_jobs
                         where last_seen >= %s - make_interval(days => %s)""",
                      (_timestamp(now), SITE_WINDOW_DAYS), int),
        "newest_first_seen": ("select max(first_seen) from public.jobs", None, lambda v: v.timestamp()),
        "postings_snapshot_at": ("select generated_ms from public.posting_snapshot where id",
                                 None, lambda v: v / 1000),
        "open_jobs_by_source": (OPEN_JOBS_BY_SOURCE_SQL, (_timestamp(now), SITE_WINDOW_DAYS),
                                _open_jobs_by_source),
    }
    try:
        conn = connect()
    except Exception:
        return summary
    try:
        with conn:
            conn.autocommit = True  # one failed read must not abort the others
            for key, (query, params, convert) in reads.items():
                try:
                    row = conn.execute(query, params).fetchone()
                    if row and row[0] is not None:
                        summary[key] = convert(row[0])
                except Exception:
                    pass
    except Exception:
        pass
    return summary


def load_unresolved_vansh_jobs(now):
    """Include the website's existing 45-day window, not just new feed entries.

    Closed copies participate too: resolving them must retain board-authoritative
    visibility and merged terms, without reopening or re-dating any row.
    """
    with connect() as conn:
        rows = conn.execute(
            """select id, url from public.jobs
               where source = 'vanshb03' and id like 'vanshb03:%%'
                 and url ~* '^https?://go[.]vansh[.]nyc/'
                 and case when closed_at is null then last_seen else first_seen end >= %s - interval '45 days'
               order by case when closed_at is null then last_seen else first_seen end desc, id""", (_timestamp(now),),
        ).fetchall()
    return [{'id': job_id, 'url': url} for job_id, url in rows]


def update_resolved_job_urls(jobs, original_urls):
    """Backfill identity/URL only; retain IDs, saved history, dates and closure."""
    rows = [(job['url'], job_identity(job), job['id'], original_urls[job['id']])
            for job in jobs if job['url'] != original_urls[job['id']]]
    if not rows:
        return
    with connect() as conn:
        conn.cursor().executemany(
            """update public.jobs set url = %s, identity = %s
               where id = %s and url = %s and source = 'vanshb03'""", rows,
        )
