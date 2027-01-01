import json
import os
import random
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from pathlib import Path
from time import monotonic, sleep
from unittest.mock import Mock, patch

import psycopg

import db
import pipeline
import state_db
import watcher


TEST_URL = os.environ.get("TEST_DATABASE_URL", "")


class CountingCursor(psycopg.Cursor):
    """Count result tuples buffered by libpq, even when Python never fetches them."""
    returned_rows = 0

    def execute(self, *args, **kwargs):
        super().execute(*args, **kwargs)
        if self.pgresult is not None:
            CountingCursor.returned_rows += self.pgresult.ntuples
        return self


def stored_value(conn, name):
    row = conn.execute("select value from public.state_docs where name = %s", (name,)).fetchone()
    assert row is not None
    return row[0]


def reference_feed_scan(source, jobs, state, now, present, inactive, excluded, live,
                        checked_at, grace_days):
    """The feed closure rules in plain Python, to compare with the SQL."""
    live = live if source == "jobright" and checked_at is not None else set()
    live_stamp = checked_at.timestamp() if checked_at is not None else 0  # only used for live IDs
    if not present and not inactive and not live:
        return state
    state = state if state is not None else {}
    stamp = now.timestamp()
    for job_id in jobs.keys() & live:
        last_seen, closed_at = jobs[job_id]
        if closed_at is None and last_seen < checked_at:
            jobs[job_id] = (checked_at, None)
    prior = dict(state.get("missing", {}))
    for job_id in prior.keys() & live:
        prior[job_id] = max(prior[job_id], live_stamp)
    if state.get("checked_at", 0) >= stamp or not (present or inactive):
        return {**state, "missing": prior} if "missing" in state else state
    previous = {job_id: last_seen for job_id, (last_seen, closed_at) in jobs.items()
                if closed_at is None and job_id.startswith(source + ":")}
    if source != "jobright" and len(previous.keys() & (present | inactive)) < len(previous) * 0.5:
        return state
    present = present - excluded
    for job_id in jobs.keys() & present:
        last_seen, closed_at = jobs[job_id]
        if closed_at is None and last_seen <= now - timedelta(hours=1):
            jobs[job_id] = (now, None)
    grace = (grace_days if source == "jobright" else 1) * 86400
    pending = {}
    for job_id in previous.keys() - present:
        since = prior.get(job_id, stamp)
        if previous[job_id].timestamp() > since:
            since = stamp
        if job_id in live:
            since = max(since, live_stamp)
        if job_id not in live and (job_id in inactive or stamp - since >= grace):
            if previous[job_id] <= now:
                jobs[job_id] = (previous[job_id], now)
        else:
            pending[job_id] = since
    return {"checked_at": stamp, "missing": pending}


def reference_board_close(board_sources_ok, seen_ids, now, *, workday_checked_at=None,
                       workday_present_ids=(), workday_live_ids=(), empty_board_sources=(), live_eligible_ids=None):
    """Original client-side board closure, retained for PostgreSQL parity tests."""
    complete = set(board_sources_ok)
    # Capped listings and live probes are evidence of presence only.
    workday_present = {}
    for job_id in set(workday_present_ids).union(workday_live_ids):
        source = job_id.split(":", 2)[:2]
        workday_present.setdefault(":".join(source), set()).add(job_id)
    sources = sorted(complete | workday_present.keys())
    if not sources:
        return
    now = db._timestamp(now)
    laptop_sources = {source for source in sources if source.startswith("workday:")
                      and workday_checked_at is not None}
    stamps = {source: (db._timestamp(workday_checked_at) if source in laptop_sources else now).timestamp()
              for source in sources}
    present = [job_id for job_id in set(seen_ids) if db.storable_text(job_id)]
    keys = [f"missing-board:{source}" for source in sources]
    with db.connect() as conn:
        # Both insertion and locking follow the same order in every scan.
        db._ensure_board_checkpoints(conn, keys)
        states = dict(conn.execute(
            """select name, value from public.state_docs
               where name = any(%s::text[]) order by name for update""", (keys,)))
        if workday_live_ids and workday_checked_at is not None:
            refresh = set(workday_live_ids)
            if live_eligible_ids is not None:
                refresh.intersection_update(live_eligible_ids)
            db._refresh_live_jobs(conn, "workday", refresh, db._timestamp(workday_checked_at))
        current = [source for source in sources
                   if states[f"missing-board:{source}"].get("checked_at", 0) < stamps[source]]
        previous = {source: {} for source in current if source in complete}
        if previous:
            # Match exact ID prefixes by equality, even for board names containing a colon.
            confirmed = [(source, job_id) for source in previous
                         if source not in empty_board_sources  # their open rows start the longer timer
                         for job_id in workday_present.get(source, ())]
            for source, job_id, last_seen in conn.execute(
                """with boards as materialized (
                       select source, length(source) - length(replace(source, ':', '')) + 1 as depth
                       from unnest(%s::text[]) as configured(source)
                   ), unseen as (
                       select j.id, j.last_seen, string_to_array(j.id, ':') as parts
                       from public.jobs as j
                       where j.closed_at is null and not exists (
                           select 1 from unnest(%s::text[]) as seen(id) where seen.id = j.id
                       )
                   ), job as (
                       select unseen.id, unseen.last_seen, depths.depth,
                              array_to_string(unseen.parts[1:depths.depth], ':') as source
                       from unseen cross join (select distinct depth from boards) as depths
                       where cardinality(unseen.parts) > depths.depth
                   )
                   select boards.source, job.id, job.last_seen
                   from job join boards using (source, depth)
                   where not exists (
                       select 1 from unnest(%s::text[], %s::text[]) as confirmed(source, id)
                       where confirmed.id = job.id and confirmed.source = boards.source
                   )""", (list(previous), present, [source for source, _ in confirmed],
                          [job_id for _, job_id in confirmed])):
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
                can_close = empty_since is None or stamp - empty_since >= (96 * 3600)
                pending = {}
                for job_id, last_seen in previous[source].items():
                    if job_id in confirmed_present:
                        continue
                    if laptop:
                        # Keep the runner sighting with this timer so capped scans of other
                        # IDs cannot hide an upsert that committed before a checkpoint failed.
                        absence = prior.get(job_id)
                        sighting = last_seen.timestamp()
                        if not isinstance(absence, dict) or absence.get("last_seen") != sighting:
                            absence = {"since": stamp, "last_seen": sighting}
                        if can_close and stamp - absence["since"] >= (24 * 3600):
                            close_laptop[job_id] = last_seen
                        else:
                            pending[job_id] = absence
                        continue
                    since = prior.get(job_id, stamp)
                    if last_seen.timestamp() > since:
                        since = stamp
                    if can_close and stamp - since >= (24 * 3600):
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
                         (db._timestamp(workday_checked_at), list(close_laptop), list(close_laptop.values())))
        if updates:
            conn.execute("""update public.state_docs as state
                            set value = changes.value, updated_at = now()
                            from jsonb_to_recordset(%s::jsonb) as changes(name text, value jsonb)
                            where state.name = changes.name""", (db.Jsonb(updates),))


class RecordingBoardConnection:
    """Small in-memory cursor for closure decisions and statement counts."""
    def __init__(self, jobs, states=None):
        self.jobs = jobs
        self.states = states or {}
        self.statements = []
        self.returned_open_rows = 0

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def transaction(self):
        return nullcontext(self)

    def execute(self, statement, params=()):
        self.statements.append(statement)
        if "call public.close_missing_board_jobs" in statement:
            boards, seen, now, checked_at, present, live, empty = params
            reference_board_close(boards, seen, now, workday_checked_at=checked_at,
                                  workday_present_ids=present, workday_live_ids=live,
                                  empty_board_sources=empty)
            return []
        if "insert into public.state_docs" in statement:
            for key in params[0]:
                self.states.setdefault(key, {})
        elif "select name, value from public.state_docs" in statement:
            return [(key, self.states[key]) for key in params[0]]
        elif "select boards.source, job.id" in statement:
            sources, seen, confirmed_sources, confirmed_ids = params
            confirmed = set(zip(confirmed_sources, confirmed_ids))
            rows = [(source, job_id, last_seen) for source in sources
                    for job_id, (last_seen, closed) in self.jobs.items()
                    if job_id.startswith(source + ":") and closed is None and job_id not in seen
                    and (source, job_id) not in confirmed]
            self.returned_open_rows += len(rows)
            return rows
        elif "select id, title, location, terms" in statement:
            return Mock(fetchall=lambda: [(job_id, "Intern", "Remote", []) for job_id in params[0]])
        elif "as sightings" in statement:
            now, ids, sightings = params
            for job_id, sighting in zip(ids, sightings):
                last_seen, closed = self.jobs[job_id]
                if closed is None and last_seen == sighting:
                    self.jobs[job_id] = (last_seen, now)
        elif "set last_seen" in statement:
            checked_at, source, ids, cutoff = params
            refreshed = []
            for job_id, (last_seen, closed) in self.jobs.items():
                if job_id in ids and job_id.startswith(source + ":") and closed is None and last_seen < cutoff:
                    self.jobs[job_id] = (checked_at, None)
                    refreshed.append((job_id,))
            return refreshed
        elif "update public.jobs" in statement:
            now, close, cutoff = params
            for job_id, (last_seen, closed) in list(self.jobs.items()):
                older = last_seen < cutoff if "and last_seen < %s" in statement else last_seen <= cutoff
                if closed is None and job_id in close and older:
                    self.jobs[job_id] = (last_seen, now)
        elif "update public.state_docs" in statement:
            if "as returning_jobs" in statement:
                boards, laptop_stamp, runner_stamp = params
                for record in boards.obj:
                    state = self.states[record["name"]]
                    observed = laptop_stamp if state.get("laptop") else runner_stamp
                    if state["checked_at"] < observed:
                        state["missing"] = {job_id: since for job_id, since in state["missing"].items()
                                            if job_id not in record["ids"]}
                return []
            for row in params[0].obj:
                self.states[row["name"]] = row["value"]
        return []


class WorkdayUpsertUnitTests(unittest.TestCase):
    def test_legacy_upsert_checks_columns_once_without_reading_jobs(self):
        from unittest.mock import MagicMock

        conn = MagicMock()
        conn.execute.return_value.fetchone.return_value = (False,)
        conn.execute.return_value.fetchall.return_value = [("greenhouse:acme:1",)]
        jobs = [{"id": f"greenhouse:acme:{i}"} for i in range(1001)]
        with patch.object(db, "classify_new_jobs") as classify:
            self.assertEqual(db.upsert_jobs(jobs, datetime.now(timezone.utc), conn=conn), {"greenhouse:acme:1"})
        classify.assert_not_called()
        statements = [str(call.args[0]) if isinstance(call.args[0], str) else call.args[0].as_string()
                      for call in conn.execute.call_args_list]
        self.assertEqual(len(statements), 3)
        self.assertIn("pg_catalog.pg_attribute", statements[0])
        self.assertNotIn("from public.jobs", statements[0])
        for upsert in statements[1:]:
            self.assertIn("insert into public.jobs", upsert)
            self.assertNotIn("posted_at", upsert)
            self.assertNotIn("alert_suppressed", upsert)

    def test_upsert_locks_all_workday_checkpoints_before_jobs(self):
        from unittest.mock import MagicMock

        conn = MagicMock()
        now = datetime(2026, 12, 29, tzinfo=timezone.utc)
        job_ids = ["greenhouse:acme:1", "workday:z/Careers/wd5:/job/A/1", "workday:a/Careers/wd5:/job/A/2"]
        db.upsert_jobs([{"id": job_id} for job_id in job_ids], now, conn=conn)
        statements = [call.args[0] for call in conn.execute.call_args_list]
        self.assertIn("insert into public.state_docs", statements[0])
        self.assertIn("order by name for update", statements[1])
        self.assertNotIn("missing' ?|", statements[1])
        self.assertEqual(conn.execute.call_args_list[1].args[1][0],
                         ["missing-board:workday:a/Careers/wd5", "missing-board:workday:z/Careers/wd5"])

    def test_upsert_sql_checks_closed_at_before_updating_a_conflict(self):
        from unittest.mock import MagicMock

        now = datetime(2026, 12, 29, tzinfo=timezone.utc)
        conn = MagicMock()
        conn.execute.return_value.fetchall.return_value = []
        db.upsert_jobs([{"id": "greenhouse:example:1"}], now, conn=conn)
        statement = conn.execute.call_args.args[0].as_string()
        condition = statement.split("closed_at = null", 1)[1]
        self.assertRegex(condition, r"where .*public\.jobs\.closed_at\s*<=")

    def test_quick_workday_return_clears_absence_in_upsert_transaction(self):
        now = datetime(2026, 12, 29, tzinfo=timezone.utc)
        source = "workday:example/Careers/wd5"
        job_id = source + ":/job/A/1"
        other = source + ":/job/A/2"
        key = "missing-board:" + source
        first_seen = now - timedelta(minutes=20)
        initial_state = {"checked_at": now.timestamp(), "laptop": True,
                         "missing": {job_id: {"since": now.timestamp(), "last_seen": first_seen.timestamp()}}}

        class SuppressedUpsert(RecordingBoardConnection):
            def execute(self, statement, params=()):
                if not isinstance(statement, str):
                    self.statements.append(statement.as_string())
                    return self
                if "pg_catalog.pg_attribute" in statement:
                    return self
                if params == ("alert-retry",):
                    return Mock(fetchone=lambda: None)
                return super().execute(statement, params)

            def fetchone(self):
                return (True,)

            def fetchall(self):
                return []  # Identical listing inside the hourly update window.

        conn = SuppressedUpsert({job_id: (first_seen, None)}, {key: initial_state})
        with patch.object(db, "connect", return_value=conn):
            db.upsert_jobs([{"id": job_id}], now + timedelta(minutes=20))
            db.close_missing_jobs({source}, {other}, now + timedelta(minutes=40),
                                  workday_checked_at=now + timedelta(minutes=40))
            db.close_missing_jobs({source}, {other}, now + timedelta(hours=24),
                                  workday_checked_at=now + timedelta(hours=24))
        self.assertEqual(conn.jobs[job_id], (first_seen, None))


class BoardClosureUnitTests(unittest.TestCase):
    def test_board_close_calls_database_without_selecting_rows(self):
        conn = Mock()
        conn.__enter__ = Mock(return_value=conn)
        conn.__exit__ = Mock()
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        with patch.object(db, "connect", return_value=conn):
            db.close_missing_jobs({"greenhouse:acme"}, {"greenhouse:acme:1"}, now)
        conn.execute.assert_called_once()
        self.assertIn("call public.close_missing_board_jobs", conn.execute.call_args.args[0])

    def test_empty_board_waits_ninety_six_hours_and_nonempty_board_waits_one_day(self):
        now = datetime(2026, 12, 29, tzinfo=timezone.utc)
        empty, partial = "greenhouse:empty", "greenhouse:partial"
        jobs = {source + ":gone": (now - timedelta(hours=1), None) for source in (empty, partial)}
        conn = RecordingBoardConnection(jobs)
        boards = {empty: [], partial: [{"id": partial + ":other", "title": "Intern"}]}
        scan = watcher.DiscoveredJobs([], boards)
        companies = [{"ats": "greenhouse", "board": board, "name": board} for board in ("empty", "partial")]

        def discover(cfg):
            for board in ("empty", "partial"):
                watcher.SOURCE_HEALTH[watcher.board_url("greenhouse", board)] = {"ok": True}
            return scan

        with patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=json.dumps({"companies": companies})), \
             patch.object(watcher, "SOURCE_HEALTH", {}), patch.object(watcher, "discover", side_effect=discover), \
             patch.object(state_db, "load_health", return_value={}), patch.object(state_db, "save_health"), \
             patch.object(pipeline, "publish_monitor_health", return_value=True), \
             patch.object(pipeline.time, "time", side_effect=lambda: observed.timestamp()), \
             patch.multiple(db, connect=lambda: conn, sync_default_top_companies=lambda cfg: None,
                            upsert_jobs=lambda *args, **kwargs: set(), refresh_feed_snapshot=lambda: None,
                            read_data_summary=lambda stamp: {"open_jobs": 0}):
            for hour in (0, 24, 72, 95, 96):
                observed = now + timedelta(hours=hour)
                self.assertEqual(pipeline.main(), 0)
                self.assertEqual(conn.jobs[empty + ":gone"][1], observed if hour == 96 else None)
                self.assertEqual(conn.jobs[partial + ":gone"][1], now + timedelta(hours=24) if hour else None)
    def test_only_absent_board_jobs_are_returned(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        source = "workday:example/Careers/wd5"
        missing, seen, live = [f"{source}:/job/Seattle/Intern_{i}" for i in range(3)]
        conn = RecordingBoardConnection({i: (now, None) for i in (missing, seen, live)})
        with patch.object(db, "connect", return_value=conn):
            db.close_missing_jobs({source}, {seen}, now, workday_present_ids={live})
        self.assertEqual(conn.states[f"missing-board:{source}"]["missing"], {missing: now.timestamp()})
        self.assertEqual(conn.returned_open_rows, 1)

    def test_every_workday_board_uses_grace_and_reappearance_resets_it(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        source = "workday:example/Careers/wd5"
        stays_missing = f"{source}:/job/Seattle/Intern_1"
        reappears = f"{source}:/job/Seattle/Intern_2"
        other = "workday:other/Careers/wd5:/job/Seattle/Intern_3"
        conn = RecordingBoardConnection({i: (now, None) for i in (stays_missing, reappears, other)})
        sources = {source, "workday:other/Careers/wd5"}
        with patch.object(db, "connect", return_value=conn):
            db.close_missing_jobs(sources, set(), now)
            self.assertTrue(all(closed is None for _, closed in conn.jobs.values()))
            db.close_missing_jobs(sources, {reappears}, now + timedelta(hours=23))
            self.assertTrue(all(closed is None for _, closed in conn.jobs.values()))
            db.close_missing_jobs(sources, set(), now + timedelta(hours=24))
            self.assertEqual(conn.jobs[stays_missing][1], now + timedelta(hours=24))
            self.assertEqual(conn.jobs[other][1], now + timedelta(hours=24))
            self.assertIsNone(conn.jobs[reappears][1])
            db.close_missing_jobs(sources, set(), now + timedelta(hours=48))
            self.assertEqual(conn.jobs[reappears][1], now + timedelta(hours=48))

    def test_sql_calls_are_bounded_for_many_boards_with_closures(self):
        now = datetime(2026, 11, 26, tzinfo=timezone.utc)

        def count(boards):
            sources = [f"greenhouse:b{i}" for i in range(boards)] + ["workday:tenant"]
            jobs = {source + ":1": (now - timedelta(days=2), None) for source in sources}
            states = {"missing-board:" + source: {
                "checked_at": (now - timedelta(days=2)).timestamp(),
                "missing": {source + ":1": (now - timedelta(days=1)).timestamp()}}
                for source in sources}
            conn = RecordingBoardConnection(jobs, states)
            with patch.object(db, "connect", return_value=conn):
                db.close_missing_jobs(sources, set(), now)
            self.assertTrue(all(closed == now for _, closed in conn.jobs.values()))
            return len(conn.statements)

        small, large = count(1), count(283)
        self.assertLessEqual(large, small + 2, (small, large))
        self.assertLessEqual(large, 8)

    def test_missing_confirmation_and_reappearance(self):
        now = datetime(2026, 11, 25, tzinfo=timezone.utc)
        job_id = "lever:acme:123"
        conn = RecordingBoardConnection({job_id: (now, None)})
        with patch.object(db, "connect", return_value=conn):
            db.close_missing_jobs(["lever:acme"], set(), now)
            self.assertEqual(conn.states["missing-board:lever:acme"]["missing"], {job_id: now.timestamp()})
            db.close_missing_jobs(["lever:acme"], set(), now + timedelta(hours=23))
            self.assertIsNone(conn.jobs[job_id][1])
            db.close_missing_jobs(["lever:acme"], {job_id}, now + timedelta(hours=23, minutes=30))
            self.assertEqual(conn.states["missing-board:lever:acme"]["missing"], {})
            db.close_missing_jobs(["lever:acme"], set(), now + timedelta(hours=24))
            db.close_missing_jobs([], set(), now + timedelta(hours=49))
            self.assertIsNone(conn.jobs[job_id][1])
            db.close_missing_jobs(["lever:acme"], set(), now + timedelta(hours=49))
            self.assertEqual(conn.jobs[job_id][1], now + timedelta(hours=49))

    def test_stale_snapshot_and_concurrent_sighting_do_not_close(self):
        now = datetime(2026, 11, 26, tzinfo=timezone.utc)
        old = now - timedelta(days=2)
        jobs = {"lever:current:1": (old, None), "lever:future:1": (old, None)}
        states = {
            "missing-board:lever:current": {"checked_at": old.timestamp(),
                "missing": {"lever:current:1": (now - timedelta(days=1)).timestamp()}},
            "missing-board:lever:future": {"checked_at": (now + timedelta(hours=1)).timestamp(),
                "missing": {"lever:future:1": old.timestamp()}},
        }

        class RacingConnection(RecordingBoardConnection):
            def execute(self, statement, params=()):
                if "update public.jobs" in statement:
                    self.jobs["lever:current:1"] = (now + timedelta(seconds=1), None)
                return super().execute(statement, params)

        conn = RacingConnection(jobs, states)
        with patch.object(db, "connect", return_value=conn):
            db.close_missing_jobs(["lever:future", "lever:current"], [], now)
        self.assertIsNone(conn.jobs["lever:current:1"][1])
        self.assertIsNone(conn.jobs["lever:future:1"][1])
        self.assertEqual(conn.states["missing-board:lever:future"], states["missing-board:lever:future"])


class LaptopBoardClosureTests(unittest.TestCase):
    start = datetime(2026, 12, 18, tzinfo=timezone.utc)
    board = "nvidia/NVIDIAExternalCareerSite/wd5"
    source = "workday:" + board
    job_id = source + ":/job/A/1"
    key = "missing-board:" + source

    def setUp(self):
        self.conn = RecordingBoardConnection({self.job_id: (self.start - timedelta(hours=1), None)})

    def scan(self, hour, *, runner_hour=None, capped=False, listed=False, probe=None, direct=False):
        observed = self.start + timedelta(hours=hour)
        now = self.start + timedelta(hours=hour if runner_hour is None else runner_hour)
        company = {"name": "NVIDIA", "ats": "workday", "tenant": "nvidia",
                   "site": "NVIDIAExternalCareerSite", "host": "wd5"}
        jobs = [] if capped else [{"id": self.source + ":/job/A/2", "title": "Intern"}]
        if listed:
            jobs.append({"id": self.job_id, "title": "Intern"})
        found = watcher.DiscoveredJobs([], {self.source: jobs},
                                       workday_checks={self.job_id: probe} if probe else {},
                                       workday_checked_at=None if direct else observed)
        health = {watcher.board_url("workday", self.board): {"ok": True, "truncated": capped}}

        def discover(cfg):
            watcher.SOURCE_HEALTH.update(health)
            return found

        with patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=json.dumps({"companies": [company]})), \
             patch.object(watcher, "discover", side_effect=discover), \
             patch.object(watcher, "SOURCE_HEALTH", {}), \
             patch.object(pipeline.state_db, "load_health", return_value={}), \
             patch.object(pipeline.state_db, "save_health"), \
             patch.object(pipeline.time, "time", return_value=now.timestamp()), \
             patch.multiple(db, sync_default_top_companies=lambda cfg: None,
                            connect=lambda: self.conn, upsert_jobs=lambda *args, **kwargs: set(),
                            refresh_feed_snapshot=lambda: None, read_data_summary=lambda now: {"open_jobs": 1}), \
             patch.object(pipeline, "publish_monitor_health", return_value=True):
            self.assertEqual(pipeline.main(), 0)

    def test_live_probe_clears_absence(self):
        self.scan(0)
        self.scan(23, capped=True, probe="live")
        self.assertEqual(self.conn.states[self.key]["missing"], {})
        self.scan(24)
        self.assertIsNone(self.conn.jobs[self.job_id][1])

    def test_live_workday_probe_refreshes_only_at_observation_time(self):
        old = self.start - timedelta(days=46)
        self.conn.jobs[self.job_id] = (old, None)
        self.scan(0, runner_hour=1, capped=True, probe="unknown")
        self.assertEqual(self.conn.jobs[self.job_id], (old, None))
        self.scan(0, runner_hour=1, capped=True, probe="live")
        self.scan(-1, runner_hour=2, capped=True, probe="live")
        self.assertEqual(self.conn.jobs[self.job_id], (self.start, None))

    def test_capped_listing_clears_absence(self):
        self.scan(0)
        self.scan(23, capped=True, listed=True)
        self.assertEqual(self.conn.states[self.key]["missing"], {})
        self.scan(24)
        self.assertIsNone(self.conn.jobs[self.job_id][1])

    def test_equal_and_older_snapshots_cannot_confirm_absence(self):
        self.scan(0)
        self.scan(23)
        checkpoint = self.conn.states[self.key].copy()
        self.scan(23, runner_hour=24)
        self.scan(22, runner_hour=25)
        self.assertIsNone(self.conn.jobs[self.job_id][1])
        self.assertEqual(self.conn.states[self.key], checkpoint)

    def test_distinct_snapshots_use_observation_time_despite_later_last_seen(self):
        self.conn.jobs[self.job_id] = (self.start + timedelta(minutes=15), None)
        self.scan(0, runner_hour=2)
        self.scan(23, runner_hour=26)
        self.assertIsNone(self.conn.jobs[self.job_id][1])
        self.scan(24, runner_hour=27)
        self.assertEqual(self.conn.jobs[self.job_id][1], self.start + timedelta(hours=24))

    def test_explicit_workday_removal_records_scan_time(self):
        self.scan(0, runner_hour=1, capped=True, probe="removed")
        self.assertEqual(self.conn.jobs[self.job_id][1], self.start)

    def test_legacy_runner_checkpoint_does_not_count_toward_laptop_grace(self):
        self.conn.states[self.key] = {"checked_at": self.start.timestamp(),
                                     "missing": {self.job_id: self.start.timestamp()}}
        self.scan(24, runner_hour=25)
        self.assertIsNone(self.conn.jobs[self.job_id][1])
        self.scan(48)
        self.assertEqual(self.conn.jobs[self.job_id][1], self.start + timedelta(hours=48))

    def test_laptop_checkpoint_without_last_seen_cannot_close_the_job(self):
        self.conn.states[self.key] = {"checked_at": self.start.timestamp(), "laptop": True,
                                     "missing": {self.job_id: self.start.timestamp()}}
        self.scan(24)
        self.assertIsNone(self.conn.jobs[self.job_id][1])
        self.scan(48)
        self.assertEqual(self.conn.jobs[self.job_id][1], self.start + timedelta(hours=48))

    def test_unknown_probe_neither_starts_nor_advances_absence(self):
        self.scan(-1, capped=True, probe="unknown")
        self.assertNotIn(self.key, self.conn.states)
        self.scan(0)
        checkpoint = self.conn.states[self.key].copy()
        self.scan(23, capped=True, probe="unknown")
        self.assertEqual(self.conn.states[self.key], checkpoint)
        self.scan(24)
        self.assertEqual(self.conn.jobs[self.job_id][1], self.start + timedelta(hours=24))

    def test_direct_workday_uses_runner_time(self):
        self.scan(0, runner_hour=1, direct=True)
        self.scan(24, direct=True)
        self.assertIsNone(self.conn.jobs[self.job_id][1])
        self.scan(24, runner_hour=25, direct=True)
        self.assertEqual(self.conn.jobs[self.job_id][1], self.start + timedelta(hours=25))


@unittest.skipUnless(TEST_URL, "set TEST_DATABASE_URL to run Postgres tests")
class JobsDatabaseTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {"DATABASE_URL": TEST_URL})
        self.env.start()
        self.addCleanup(self.env.stop)
        root = Path(__file__).resolve().parents[1]
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("drop schema if exists public cascade")
            conn.execute("create schema public")
            conn.execute("drop schema if exists auth cascade")
            conn.execute("drop role if exists anon")
            conn.execute("drop role if exists authenticated")
            conn.execute("drop role if exists service_role")
            conn.execute((root / "supabase/tests/local_auth_stub.sql").read_bytes())
            for name in ("20261126000000_init.sql", "20261129000000_workday_results.sql",
                         "20270101000500_workday_link_candidates.sql",
                         "20270101000700_board_closing.sql", "20270101001600_partial_boards.sql"):
                conn.execute((root / "supabase/migrations" / name).read_bytes())
            # The alerts migration needs the whole schema; these tests need only its columns.
            conn.execute("""alter table public.jobs add column posted_at timestamptz,
                            add column alert_suppressed boolean not null default true""")

    @staticmethod
    def job(**changes):
        return {
            "id": "greenhouse:acme:123", "company": "Acme", "title": "SWE Intern",
            "location": "Remote", "url": "https://boards.greenhouse.io/acme/jobs/123",
            "terms": ["Summer 2027"], "category": "Software", **changes,
        }

    def test_board_closure_matches_original_on_1000_random_scan_sequences(self):
        rng = random.Random(57182)
        start = datetime(2026, 12, 18, tzinfo=timezone.utc)
        regular = "greenhouse:acme"
        nested = regular + ":north"
        workday = "workday:tenant/Careers/wd5"
        capped = "workday:capped/Careers/wd5"
        boards = (regular, nested, workday, capped)
        ids = [f"{source}:{i}" for source in boards for i in range(3)]
        # One ID belongs to both the regular and nested prefix. The Workday ID's
        # feed copy shares its identity but must have independent closure state.
        feed_id, workday_id = "jobright:duplicate", f"{workday}:0"
        ids.append(feed_id)
        with db.connect() as conn:
            for case in range(1000):
                now = start + timedelta(microseconds=case * 127)
                before = now - timedelta(hours=rng.choice([24, 48, 120]))
                seeded = [
                    (job_id, "shared" if job_id in (feed_id, workday_id) else job_id,
                     job_id.split(":")[0], before, before + timedelta(hours=rng.choice([-1, 0, 1])),
                     before if rng.random() < 0.15 else None)
                    for job_id in ids
                ]
                finish = now + timedelta(hours=rng.choice([23, 24, 25, 95, 96, 97]))
                prior = rng.sample(ids, 4)
                workday_missing = {
                    i: {"since": before.timestamp(), "last_seen": seen.timestamp()}
                    for i, _, _, _, seen, _ in seeded if i in prior
                }
                initial = {
                    regular: {"checked_at": before.timestamp(), "missing": {i: before.timestamp() for i in prior}},
                    workday: {"checked_at": before.timestamp(), "laptop": True, "missing": workday_missing},
                }
                if rng.random() < 0.3:
                    initial[workday] = {"checked_at": before.timestamp(),
                                        "missing": {i: timer["since"] for i, timer in workday_missing.items()}}
                if rng.random() < 0.3:
                    initial[regular]["checked_at"] = finish.timestamp()  # stale scan

                present = set(rng.sample(ids[:-1], rng.randrange(6)))
                laptop_present = {i for i in present if i.startswith(capped + ":")}
                live = {i for i in rng.sample(ids[:-1], 3) if i.startswith("workday:")}
                removed = {i for i in rng.sample(ids[:-1], 3) if i.startswith(capped + ":")} - live
                complete = {regular, workday} | ({nested} if rng.random() < 0.5 else set())
                empty = {board for board in complete if rng.random() < 0.5}
                first_seen = present - {i for i in present if any(i.startswith(b + ":") for b in empty)}
                second_seen = first_seen | set(rng.sample(ids[:-1], 3))
                second_empty = {b for b in empty if not any(i.startswith(b + ":") for i in second_seen)}
                checked = rng.choice([None, now - timedelta(hours=1), now])
                final_checked = finish if checked is not None else None
                eligible = set(rng.sample(ids[:-1], 6))

                def snapshot(close):
                    conn.execute("delete from public.jobs")
                    conn.execute("delete from public.state_docs")
                    conn.cursor().executemany(
                        """insert into public.jobs (id, identity, source, first_seen, last_seen, closed_at, company, title, url)
                           values (%s, %s, %s, %s, %s, %s, 'Acme', 'Intern', 'https://example.invalid')""", seeded)
                    conn.cursor().executemany(
                        "insert into public.state_docs (name, kind, value) values (%s, 'value', %s)",
                        [("missing-board:" + board, db.Jsonb(value)) for board, value in initial.items()])
                    with patch.object(db, "connect", return_value=nullcontext(conn)):
                        close(complete, first_seen, now, workday_checked_at=checked,
                              workday_present_ids=laptop_present, empty_board_sources=empty)
                        close(complete, second_seen, finish, workday_checked_at=final_checked,
                              workday_present_ids=laptop_present, workday_live_ids=live,
                              live_eligible_ids=eligible, empty_board_sources=second_empty)
                        db.close_confirmed_workday_jobs(removed, second_seen, finish, final_checked)
                    return (conn.execute("select id, last_seen, closed_at from public.jobs order by id").fetchall(),
                            conn.execute("select name, value from public.state_docs order by name").fetchall())

                with self.subTest(case=case):
                    self.assertEqual(snapshot(reference_board_close), snapshot(db.close_missing_jobs))

    def test_board_closure_returns_zero_rows_at_peak_scale(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        boards = [f"greenhouse:board{i}" for i in range(700)]
        ids = {f"{boards[i % len(boards)]}:{i}" for i in range(22_750)}
        with psycopg.connect(TEST_URL, cursor_factory=CountingCursor) as conn:
            conn.execute("""insert into public.jobs (id, identity, source, first_seen, last_seen, company, title, url)
                            select id, id, 'greenhouse', seen_at, seen_at, 'Acme', 'Intern', 'https://example.invalid'
                            from (select id, case when ordinal <= 11 then %s else %s end as seen_at
                                  from unnest(%s::text[]) with ordinality as ids(id, ordinal)) as sightings""",
                         (now, now - timedelta(days=2), sorted(ids)))
            with patch.object(db, "connect", return_value=nullcontext(conn)):
                missing = min(ids)
                db.close_missing_jobs(boards, ids - {missing}, now)
                self.assertEqual(stored_value(conn, "missing-board:" + missing.rsplit(":", 1)[0])["missing"],
                                 {missing: now.timestamp()})
                CountingCursor.returned_rows = 0
                db.close_missing_jobs(boards, ids - {missing}, now + timedelta(hours=24))
                self.assertEqual(CountingCursor.returned_rows, 0)
                self.assertEqual(conn.execute("select id from public.jobs where closed_at is not null").fetchall(),
                                 [(missing,)])

    def test_feed_closing_returns_only_checkpoint_gate_at_scale(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        ids = [f"simplify:{i}" for i in range(3000)]
        db.upsert_jobs([self.job(id=job_id) for job_id in ids], now - timedelta(days=3))
        db.close_missing_feed_jobs({"simplify": set(ids[1:])}, now - timedelta(days=1))
        with psycopg.connect(TEST_URL, cursor_factory=CountingCursor) as conn:
            CountingCursor.returned_rows = 0
            db.close_missing_feed_jobs({"simplify": set(ids[1:])}, now, conn=conn)
            self.assertLessEqual(CountingCursor.returned_rows, 3)
            self.assertEqual(conn.execute("select id from public.jobs where closed_at = %s",
                                          (now,)).fetchall(), [(ids[0],)])

    def test_feed_retention_guard_uses_raw_presence(self):
        now = datetime(2026, 12, 1, tzinfo=timezone.utc)
        ids = [f"simplify:{i}" for i in range(4)]
        present, excluded = {"simplify": set(ids)}, {"simplify": set(ids[:3])}
        with db.connect() as conn:
            db.upsert_jobs([self.job(id=i) for i in ids], now, conn=conn)
            db.close_missing_feed_jobs(present, now, title_excluded_ids=excluded, conn=conn)
            state = stored_value(conn, "missing-feed:simplify")
            self.assertEqual(state["missing"], dict.fromkeys(ids[:3], now.timestamp()))
            later = now + timedelta(days=1)
            db.close_missing_feed_jobs(present, later, title_excluded_ids=excluded, conn=conn)
            self.assertEqual(set(conn.execute("select id from public.jobs where closed_at = %s",
                                               (later,))), {(i,) for i in ids[:3]})

    def test_all_inactive_feed_closes_every_listed_job(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        ids = {f"simplify:{i}" for i in range(4)}
        db.upsert_jobs([self.job(id=i) for i in ids], now - timedelta(hours=1))
        db.close_missing_feed_jobs({"simplify": set()}, now, {"simplify": ids})
        with db.connect() as conn:
            self.assertEqual(set(conn.execute("select id from public.jobs where closed_at = %s", (now,))),
                             {(i,) for i in ids})

    def test_live_check_counts_even_when_the_jobright_scan_cannot_close(self):
        now = datetime(2026, 12, 29, tzinfo=timezone.utc)
        checked = now - timedelta(minutes=10)
        live, filtered, unknown = "jobright:ab", "jobright:cd", "jobright:bc"
        old = (checked - timedelta(days=31)).timestamp()
        key, seen = "missing-feed:jobright", now - timedelta(days=40)
        for scan, checkpoint in (({}, now.timestamp() - 60), ({"jobright": {"jobright:ef"}}, now.timestamp())):
            with self.subTest(scan=scan), db.connect() as conn:
                conn.execute("delete from public.jobs")
                conn.execute("delete from public.state_docs")
                db.upsert_jobs([self.job(id=i) for i in (live, filtered, unknown)], seen, conn=conn)
                conn.execute("insert into public.state_docs (name, kind, value) values (%s, 'value', %s)",
                             (key, db.Jsonb({"checked_at": checkpoint,
                                             "missing": dict.fromkeys((live, filtered, unknown), old)})))
                db.close_missing_feed_jobs(scan, now, jobright_live_ids={live, filtered},
                                           jobright_checked_at=checked, live_eligible_ids={live}, conn=conn)
                self.assertEqual(dict((i, (s, c)) for i, s, c in conn.execute(
                    "select id, last_seen, closed_at from public.jobs")),
                    {live: (checked, None), filtered: (seen, None), unknown: (seen, None)})
                state = stored_value(conn, key)
                self.assertEqual(state, {"checked_at": checkpoint, "missing": {
                    live: checked.timestamp(), filtered: checked.timestamp(), unknown: old}})

    def test_malformed_timers_restart_instead_of_closing_or_failing(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        ids = [f"simplify:{i}" for i in range(5)]
        db.upsert_jobs([self.job(id=i) for i in ids], now - timedelta(days=3))
        with db.connect() as conn:
            conn.execute("insert into public.state_docs (name, kind, value) values (%s, 'value', %s)",
                         ("missing-feed:simplify", db.Jsonb({"missing": {
                             ids[0]: str(now.timestamp() - 90000), ids[1]: "bad", ids[2]: None}})))
        db.close_missing_feed_jobs({"simplify": set(ids[2:])}, now)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select count(*) from public.jobs where closed_at is not null")
                             .fetchone(), (0,))
            state = stored_value(conn, "missing-feed:simplify")
        self.assertEqual(state["missing"], dict.fromkeys(ids[:2], now.timestamp()))

    def test_ids_postgres_cannot_store_do_not_stop_closing(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        board, bad = "greenhouse:acme", ("\ud800", "\x00")
        db.upsert_jobs([self.job(id="simplify:1"), self.job(id="simplify:2"), self.job(id=f"{board}:1")],
                       now - timedelta(hours=2))
        db.close_missing_feed_jobs({"simplify": {"simplify:1"}}, now,
                                   {"simplify": {"simplify:2", *(f"simplify:{b}" for b in bad)}})
        db.close_missing_jobs({board}, {f"{board}:{b}" for b in bad}, now)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select id from public.jobs where closed_at = %s", (now,)).fetchall(),
                             [("simplify:2",)])
            state = stored_value(conn, f"missing-board:{board}")
        self.assertEqual(state["missing"], {f"{board}:1": now.timestamp()})

    def test_colon_board_closes_only_missing_job_and_returns_no_rows(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        # The established prefix rule also supports board names containing a colon.
        source = "greenhouse:acme:engineering"
        ids = [f"{source}:{i}" for i in range(3000)]
        db.upsert_jobs([self.job(id=job_id) for job_id in ids], now - timedelta(days=3))
        first_scan = now - timedelta(days=1)
        key = f"missing-board:{source}"
        db.close_missing_jobs({source}, set(ids[1:]), first_scan)
        with psycopg.connect(TEST_URL, cursor_factory=CountingCursor) as conn:
            self.assertEqual(stored_value(conn, key),
                             {"checked_at": first_scan.timestamp(), "missing": {ids[0]: first_scan.timestamp()}})
            CountingCursor.returned_rows = 0
            with patch.object(db, "connect", return_value=nullcontext(conn)):
                db.close_missing_jobs({source}, set(ids[1:]), now)
            self.assertEqual(CountingCursor.returned_rows, 0)
            self.assertEqual(conn.execute("select id, closed_at from public.jobs where closed_at is not null")
                             .fetchall(), [(ids[0], now)])
            self.assertEqual(stored_value(conn, key), {"checked_at": now.timestamp(), "missing": {}})

    def test_runner_scan_preserves_absence_from_unmarked_laptop_timer(self):
        start = datetime(2026, 12, 18, tzinfo=timezone.utc)
        source = "workday:example/Careers/wd5"
        key = f"missing-board:{source}"
        job_id = source + ":/job/A/1"
        first_seen = start - timedelta(hours=1)
        db.upsert_jobs([self.job(id=job_id, source="workday")], first_seen)
        with db.connect() as conn:
            conn.execute("update public.state_docs set value = %s where name = %s",
                         (db.Jsonb({"checked_at": start.timestamp(), "missing": {
                             job_id: {"since": start.timestamp(), "last_seen": first_seen.timestamp()}
                         }}), key))

        before_grace = start + timedelta(hours=24) - timedelta(seconds=1)
        db.close_missing_jobs({source}, set(), before_grace)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select closed_at from public.jobs where id = %s", (job_id,))
                             .fetchone(), (None,))
            self.assertEqual(stored_value(conn, key),
                             {"checked_at": before_grace.timestamp(), "missing": {job_id: start.timestamp()}})

        after_grace = start + timedelta(hours=24)
        db.close_missing_jobs({source}, set(), after_grace)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select closed_at from public.jobs where id = %s", (job_id,))
                             .fetchone(), (after_grace,))
            self.assertEqual(stored_value(conn, key), {"checked_at": after_grace.timestamp(), "missing": {}})

    def test_hourly_upsert_returns_only_new_rows_at_scale(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        refreshed_at = now + timedelta(hours=1)
        jobs = [self.job(id=f"greenhouse:acme:{i}") for i in range(3000)]
        added = self.job(id="greenhouse:acme:new")
        db.upsert_jobs(jobs, now)
        with psycopg.connect(TEST_URL, cursor_factory=CountingCursor) as conn:
            CountingCursor.returned_rows = 0
            self.assertEqual(db.upsert_jobs([*jobs, added], refreshed_at, conn=conn), {added["id"]})
            # The schema check returns one boolean, and the upsert returns only the new ID.
            self.assertEqual(CountingCursor.returned_rows, 2)
            self.assertEqual(conn.execute("select count(*) from public.jobs where first_seen = %s "
                                          "and last_seen = %s", (now, refreshed_at)).fetchone(), (3000,))

    def test_feed_closing_matches_python_reference(self):
        randomizer = random.Random(49138)
        now = datetime(2026, 12, 18, 12, 0, 0, 123457, tzinfo=timezone.utc)
        stamp = now.timestamp()
        with db.connect() as conn:
            for source in ("simplify", "vanshb03", "jobright"):
                key = f"missing-feed:{source}"
                ids = [f"{source}:{i}" for i in range(13)] + [f"alias:{source}"]
                for case in range(20):
                    with self.subTest(source=source, case=case):
                        conn.execute("delete from public.jobs")
                        conn.execute("delete from public.state_docs")
                        grace_days = randomizer.choice([1, 2, 30])
                        grace = (grace_days if source == "jobright" else 1) * 86400
                        jobs = {job_id: (now + randomizer.choice([
                            -timedelta(days=40), -timedelta(hours=1),
                            -timedelta(microseconds=1), timedelta(microseconds=1),
                        ]), now if job_id == ids[12] else None) for job_id in ids}
                        # These open rows are excluded from closure by ID prefix but can refresh.
                        jobs[ids[-1]] = (now - timedelta(days=2), None)
                        db.upsert_jobs([self.job(id=i, source=source) for i in ids], now, conn=conn)
                        conn.execute("""
                            update public.jobs as j set last_seen = v.last_seen, closed_at = v.closed_at
                            from unnest(%s::text[], %s::timestamptz[], %s::timestamptz[])
                              as v(id, last_seen, closed_at)
                            where j.id = v.id
                            """, (ids, [jobs[i][0] for i in ids], [jobs[i][1] for i in ids]))
                        state = None
                        if case > 0:
                            state = {
                                "checked_at": (stamp if case == 1 else stamp + 1 if case == 2
                                               else stamp - 1),
                                "missing": {i: stamp - grace + randomizer.choice([-1e-6, 0, 1e-6])
                                            for i in ids if randomizer.random() < 0.8},
                            }
                            conn.execute("insert into public.state_docs (name, kind, value) "
                                         "values (%s, 'value', %s)", (key, db.Jsonb(state)))
                        present = set(randomizer.sample(ids[:12], case % 13)) | {ids[-1]}
                        inactive = set(randomizer.sample(ids[:12], 3))
                        if case in (3, 4):
                            # Just below and exactly at 50% retention.
                            present, inactive = set(ids[:case + 2]), set()
                        excluded = set(randomizer.sample(ids[:12], 3))
                        live = set(randomizer.sample(ids[:12], 3))
                        checked_at = randomizer.choice([
                            None, now - timedelta(days=2, microseconds=7),
                            now - timedelta(hours=1, microseconds=3), now + timedelta(hours=1),
                        ])
                        expected = reference_feed_scan(source, jobs, state, now, present,
                                                       inactive, excluded, live, checked_at, grace_days)
                        db.close_missing_feed_jobs(
                            {source: present}, now, {source: inactive}, grace_days, {source: excluded},
                            jobright_live_ids=live, jobright_checked_at=checked_at, conn=conn,
                        )
                        rows = conn.execute("select id, last_seen, closed_at from public.jobs")
                        self.assertEqual({i: (seen, closed) for i, seen, closed in rows}, jobs)
                        row = conn.execute("select value from public.state_docs where name = %s",
                                           (key,)).fetchone()
                        self.assertEqual(row[0] if row else None, expected)

    def test_committed_workday_listing_resets_grace_after_checkpoint_failure(self):
        start = datetime(2026, 12, 18, tzinfo=timezone.utc)
        for other_capped_scan in (False, True):
            with self.subTest(other_capped_scan=other_capped_scan):
                source = f"workday:example/Careers/wd{int(other_capped_scan)}"
                job = self.job(id=source + ":/job/A/1", source="workday")
                other = self.job(id=source + ":/job/A/2", source="workday")
                db.upsert_jobs([job, other], start - timedelta(hours=1))
                db.close_missing_jobs({source}, {other["id"]}, start, workday_checked_at=start)

                sighting = start + timedelta(hours=23)
                db.upsert_jobs([job], sighting)
                with db.connect() as conn, conn.transaction(force_rollback=True):
                    conn.execute("""
                        create function public.fail_board_checkpoint() returns trigger language plpgsql as $$
                        begin
                            raise exception 'checkpoint failed';
                        end;
                        $$;
                        create trigger fail_board_checkpoint before update of value on public.state_docs
                        for each row execute function public.fail_board_checkpoint();
                    """)
                    key = f"missing-board:{source}"
                    checkpoint = stored_value(conn, key)
                    with self.assertRaisesRegex(psycopg.errors.RaiseException, "checkpoint failed"), \
                         conn.transaction(), patch.object(db, "connect", return_value=nullcontext(conn)):
                        db.close_missing_jobs(set(), {job["id"]}, sighting, workday_checked_at=sighting,
                                              workday_present_ids={job["id"]})
                    self.assertEqual(stored_value(conn, key), checkpoint)
                if other_capped_scan:
                    other_scan = start + timedelta(hours=23, minutes=30)
                    db.close_missing_jobs(set(), {other["id"]}, other_scan, workday_checked_at=other_scan,
                                          workday_present_ids={other["id"]})

                for hour, closed_at in ((24, None), (47, None), (48, start + timedelta(hours=48))):
                    observed = start + timedelta(hours=hour)
                    db.close_missing_jobs({source}, {other["id"]}, observed, workday_checked_at=observed)
                    with psycopg.connect(TEST_URL) as conn:
                        row = conn.execute("select last_seen, closed_at from public.jobs where id = %s",
                                           (job["id"],)).fetchone()
                    self.assertEqual(row, (sighting, closed_at))

    def test_quick_workday_return_commits_checkpoint_reset_despite_suppressed_last_seen(self):
        start = datetime(2026, 12, 29, tzinfo=timezone.utc)
        source = "workday:example/Careers/wd5"
        job = self.job(id=source + ":/job/A/1", source="workday")
        first_seen = start - timedelta(minutes=20)
        db.upsert_jobs([job], first_seen)
        db.close_missing_jobs({source}, set(), start, workday_checked_at=start)
        back = start + timedelta(minutes=20)
        db.upsert_jobs([job], back, workday_checked_at=back)
        # Skip the returning scan's closure transaction, as if it failed after the upsert committed.
        for delay in (timedelta(minutes=40), timedelta(hours=24)):
            observed = start + delay
            db.close_missing_jobs({source}, set(), observed, workday_checked_at=observed)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select last_seen, closed_at from public.jobs where id = %s",
                                          (job["id"],)).fetchone(), (first_seen, None))
        observed = start + timedelta(hours=24, minutes=40)
        db.close_missing_jobs({source}, set(), observed, workday_checked_at=observed)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select closed_at from public.jobs where id = %s",
                                          (job["id"],)).fetchone(), (observed,))

    def test_overlapping_workday_upsert_and_board_closure_do_not_deadlock(self):
        start = datetime(2026, 12, 29, tzinfo=timezone.utc)
        workday_source = "workday:example/Careers/wd5"
        greenhouse = self.job()
        workday = self.job(id=workday_source + ":/job/A/1", source="workday")
        end = start + timedelta(days=1)
        db.upsert_jobs([greenhouse, workday], start - timedelta(hours=1))
        db.close_missing_jobs({"greenhouse:acme", workday_source}, {workday["id"]}, start)

        with psycopg.connect(TEST_URL) as closer, psycopg.connect(TEST_URL) as upserter, \
             ThreadPoolExecutor(max_workers=1) as pool:
            pid = upserter.info.backend_pid
            closer.execute("set local lock_timeout = '5s'")
            upserter.execute("set local lock_timeout = '5s'")
            closer.execute("select name from public.state_docs order by name for update")
            closer.execute("select id from public.jobs where id = %s for update", (workday["id"],))

            def upsert():
                try:
                    db.upsert_jobs([greenhouse, workday], end + timedelta(minutes=1), conn=upserter)
                    upserter.commit()
                except BaseException:
                    upserter.rollback()
                    raise

            future = pool.submit(upsert)
            try:
                deadline = monotonic() + 3
                while not closer.execute("select pg_blocking_pids(%s)", (pid,)).fetchall()[0][0]:
                    if future.done():
                        future.result()
                        self.fail("Upsert finished while closure held the Workday locks")
                    self.assertLess(monotonic(), deadline, "Upsert did not wait for closure")
                    sleep(0.01)
                with patch.object(db, "connect", return_value=closer):
                    db.close_missing_jobs({"greenhouse:acme"}, set(), end)
            finally:
                if not closer.closed:
                    closer.rollback()
            future.result(timeout=5)
        with db.connect() as conn:
            self.assertEqual(dict(conn.execute("select id, closed_at from public.jobs")),
                             {greenhouse["id"]: None, workday["id"]: None})

    def test_newer_laptop_scan_reopens_a_job_closed_by_an_older_scan(self):
        start = datetime(2026, 12, 29, 10, tzinfo=timezone.utc)
        read_at = start + timedelta(minutes=35)
        for method in ("absence", "probe"):
            with self.subTest(method=method):
                source = f"workday:{method}/Careers/wd5"
                job = self.job(id=source + ":/job/A/1", source="workday")
                db.upsert_jobs([job], start - timedelta(days=2))
                if method == "absence":
                    prior = start - timedelta(days=1)
                    db.close_missing_jobs({source}, set(), prior, workday_checked_at=prior)
                    db.close_missing_jobs({source}, set(), read_at, workday_checked_at=start)
                else:
                    db.close_confirmed_workday_jobs({job["id"]}, set(), read_at, start)
                query = "select closed_at from public.jobs where id = %s"
                db.upsert_jobs([job], read_at, workday_checked_at=start - timedelta(minutes=1))
                with db.connect() as conn:
                    self.assertEqual(conn.execute(query, (job["id"],)).fetchone(), (start,))
                db.upsert_jobs([job], read_at + timedelta(minutes=5), workday_checked_at=start + timedelta(minutes=30))
                with db.connect() as conn:
                    self.assertEqual(conn.execute(query, (job["id"],)).fetchone(), (None,))

    def test_empty_board_and_nonempty_board_close_at_different_thresholds(self):
        start = datetime(2026, 12, 29, tzinfo=timezone.utc)
        sources = {"greenhouse:empty", "greenhouse:partial"}
        db.upsert_jobs([self.job(id=source + ":gone") for source in sources], start - timedelta(hours=1))
        for hour in (0, 24, 72, 95, 96):
            observed = start + timedelta(hours=hour)
            db.close_missing_jobs(sources, {"greenhouse:partial:other"}, observed,
                                  empty_board_sources={"greenhouse:empty"})
            with db.connect() as conn:
                self.assertEqual(dict(conn.execute("select id, closed_at from public.jobs")), {
                    "greenhouse:empty:gone": observed if hour == 96 else None,
                    "greenhouse:partial:gone": start + timedelta(hours=24) if hour else None,
                })

    def test_a_board_that_suddenly_loses_most_jobs_waits_as_long_as_an_empty_one(self):
        start = datetime(2026, 12, 29, tzinfo=timezone.utc)
        sources = {"greenhouse:cut", "greenhouse:trimmed", "greenhouse:back"}
        jobs = {source: [self.job(id=f"{source}:{n}") for n in range(30)] for source in sources}
        db.upsert_jobs([job for group in jobs.values() for job in group], start - timedelta(hours=1))

        def closed():
            with db.connect() as conn:
                return dict(conn.execute("""select split_part(id, ':', 2), count(closed_at)::int
                                            from public.jobs group by 1""").fetchall())

        for hour in (0, 24, 72, 95, 96):
            # "cut" answers with 10 of its 30 jobs, "trimmed" with 20, and "back" recovers on the second day.
            seen = {job["id"] for job in jobs["greenhouse:cut"][:10] + jobs["greenhouse:trimmed"][:20]
                    + jobs["greenhouse:back"][:None if hour == 72 else 5]}
            db.close_missing_jobs(sources, seen, start + timedelta(hours=hour))
            self.assertEqual(closed(), {"cut": 20 if hour == 96 else 0, "trimmed": 10 if hour else 0, "back": 0}, hour)

    def test_a_posting_that_loses_its_link_keeps_the_last_good_one(self):
        now = datetime(2026, 12, 29, tzinfo=timezone.utc)
        job = self.job(url="https://example.test/jobs/123")
        db.upsert_jobs([job], now)
        query = "select title, url, identity from public.jobs"
        with db.connect() as conn:
            [(_, _, identity)] = conn.execute(query).fetchall()
        db.upsert_jobs([{**job, "url": "", "title": "New title"}], now + timedelta(minutes=10))
        with db.connect() as conn:
            self.assertEqual(conn.execute(query).fetchone(), ("New title", job["url"], identity))
        db.upsert_jobs([{**job, "url": "https://example.test/jobs/456"}], now + timedelta(minutes=20))
        with db.connect() as conn:
            [(_, url, _)] = conn.execute(query).fetchall()
        self.assertEqual(url, "https://example.test/jobs/456")

    def test_late_upsert_cannot_undo_a_committed_board_closure(self):
        t0 = datetime(2026, 12, 29, tzinfo=timezone.utc)
        job = self.job()
        db.upsert_jobs([job], t0)
        db.close_missing_jobs({"greenhouse:acme"}, set(), t0)
        closed = t0 + timedelta(hours=24)
        db.close_missing_jobs({"greenhouse:acme"}, set(), closed)
        late = closed - timedelta(minutes=10)
        db.upsert_jobs([{**job, "title": "Older listing"}], late)
        db.close_missing_jobs({"greenhouse:acme"}, {job["id"]}, late)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select title, last_seen, closed_at from public.jobs").fetchone(),
                             (job["title"], t0, closed))
        db.upsert_jobs([job], closed + timedelta(minutes=1))
        with db.connect() as conn:
            self.assertEqual(conn.execute("select closed_at from public.jobs").fetchone(), (None,))

    def test_board_closure_sql_preserves_sighting_committed_after_selection(self):
        now = datetime(2026, 12, 29, tzinfo=timezone.utc)
        job, missing = self.job(), self.job(id="greenhouse:acme:456")
        db.upsert_jobs([job, missing], now - timedelta(days=2))
        db.close_missing_jobs({"greenhouse:acme"}, set(), now - timedelta(days=1))
        with db.connect() as sighting, db.connect() as closing, ThreadPoolExecutor(max_workers=1) as pool:
            db.upsert_jobs([job], now + timedelta(seconds=1), conn=sighting)
            closing.execute("set local lock_timeout = '5s'")
            pid = closing.info.backend_pid

            def close():
                with patch.object(db, "connect", return_value=nullcontext(closing)):
                    db.close_missing_jobs({"greenhouse:acme"}, set(), now)
                closing.commit()

            future = pool.submit(close)
            try:
                deadline = monotonic() + 3
                while not sighting.execute("select pg_blocking_pids(%s)", (pid,)).fetchall()[0][0]:
                    if future.done():
                        future.result()
                        self.fail("Closure finished while the newer sighting held the job lock")
                    self.assertLess(monotonic(), deadline, "Closure did not wait for the sighting")
                    sleep(0.01)
            finally:
                sighting.commit()
            future.result(timeout=5)
            self.assertEqual(dict(closing.execute("select id, closed_at from public.jobs")),
                             {job["id"]: None, missing["id"]: now})

    def test_workday_absence_closes_on_time_with_runner_sightings_before_first_read(self):
        start = datetime(2026, 12, 18, tzinfo=timezone.utc)
        source = "workday:example/Careers/wd5"
        job = self.job(id=source + ":/job/A/1", source="workday")
        other = self.job(id=source + ":/job/A/2", source="workday")
        db.upsert_jobs([job, other], start + timedelta(minutes=15))
        db.close_missing_jobs({source}, {other["id"]}, start + timedelta(hours=2), workday_checked_at=start)
        now = start + timedelta(hours=25)
        db.close_missing_jobs({source}, {other["id"]}, now, workday_checked_at=start + timedelta(hours=24))
        with psycopg.connect(TEST_URL) as conn:
            (closed_at,), = conn.execute("select closed_at from public.jobs where id = %s", (job["id"],)).fetchall()
        self.assertEqual(closed_at, start + timedelta(hours=24))

    def test_returns_only_new_ids_and_keeps_first_seen_stable(self):
        first = datetime(2026, 11, 25, tzinfo=timezone.utc)
        job = self.job()
        self.assertEqual(db.upsert_jobs([job], first), {job["id"]})
        self.assertEqual(db.upsert_jobs([job], first + timedelta(minutes=10)), set())

        changed = self.job(title="Software Engineering Intern", location="Austin")
        self.assertEqual(db.upsert_jobs([changed], first + timedelta(minutes=20)), set())
        with psycopg.connect(TEST_URL) as conn:
            row = conn.execute(
                "select first_seen, last_seen, title, location from public.jobs where id = %s",
                (job["id"],),
            ).fetchone()
        self.assertEqual(row, (first, first + timedelta(minutes=20),
                               "Software Engineering Intern", "Austin"))

    def test_duplicate_ids_use_the_last_job_record(self):
        now = datetime(2026, 11, 25, tzinfo=timezone.utc)
        first = self.job(title="First copy")
        last = self.job(title="Last copy", location="New York")
        self.assertEqual(db.upsert_jobs([first, last], now), {first["id"]})
        with psycopg.connect(TEST_URL) as conn:
            row = conn.execute(
                "select title, location from public.jobs where id = %s", (first["id"],)
            ).fetchone()
        self.assertEqual(row, ("Last copy", "New York"))

    def test_jobs_are_written_in_batches_without_losing_inserted_ids(self):
        jobs = [
            self.job(id=f"greenhouse:acme:{index}",
                     url=f"https://boards.greenhouse.io/acme/jobs/{index}")
            for index in range(1001)
        ]
        ids = {job["id"] for job in jobs}
        self.assertEqual(db.upsert_jobs(jobs, datetime(2026, 11, 25, tzinfo=timezone.utc)), ids)
        with psycopg.connect(TEST_URL) as conn:
            count = conn.execute("select count(*) from public.jobs").fetchall()[0][0]
        self.assertEqual(count, 1001)

    def test_last_seen_only_advances_after_one_hour_when_fields_are_unchanged(self):
        first = datetime(2026, 11, 25, tzinfo=timezone.utc)
        job = self.job()
        db.upsert_jobs([job], first)
        db.upsert_jobs([job], first + timedelta(minutes=59))
        with psycopg.connect(TEST_URL) as conn:
            recent = conn.execute("select last_seen from public.jobs where id = %s",
                                  (job["id"],)).fetchall()[0][0]
        self.assertEqual(recent, first)

        db.upsert_jobs([job], first + timedelta(hours=1, seconds=1))
        with psycopg.connect(TEST_URL) as conn:
            last_seen = conn.execute(
                "select first_seen, last_seen from public.jobs where id = %s", (job["id"],)
            ).fetchone()
        self.assertEqual(last_seen, (first, first + timedelta(hours=1, seconds=1)))

    def test_batched_board_closures_and_query_count(self):
        now = datetime(2026, 11, 25, tzinfo=timezone.utc)
        boards = [f"greenhouse:b{i}" for i in range(283)]
        workday = "workday:tenant"
        jobs = [self.job(id=source + ":1") for source in boards + [workday]]
        jobs += [self.job(id="greenhouse:excluded:1"),
                 self.job(id="greenhouse:b0:seen")]
        db.upsert_jobs(jobs, now - timedelta(days=2))
        db.close_missing_jobs(boards + [workday], set(), now - timedelta(days=1))
        # A newer checkpoint for b1 blocks this older scan; b2 reappears.
        with psycopg.connect(TEST_URL) as conn:
            conn.execute("update public.state_docs set value = %s where name = %s",
                         (db.Jsonb({"checked_at": (now + timedelta(hours=1)).timestamp(),
                                    "missing": {}}), "missing-board:" + boards[1]))
        db.upsert_jobs([jobs[2]], now - timedelta(hours=1))

        class CountedConnection:
            def __init__(self):
                self.conn = db_connect()
                self.calls = 0
            def __enter__(self):
                self.conn.__enter__()
                return self
            def __exit__(self, *args):
                return self.conn.__exit__(*args)
            def execute(self, *args):
                self.calls += 1
                return self.conn.execute(*args)

        db_connect = db.connect
        counted = CountedConnection()
        with patch.object(db, "connect", return_value=counted):
            db.close_missing_jobs(boards + [workday, boards[0]],
                                  {"greenhouse:b0:seen"}, now)
        self.assertLessEqual(counted.calls, 8)
        with psycopg.connect(TEST_URL) as conn:
            rows = dict(conn.execute("select id, closed_at from public.jobs"))
        self.assertEqual(rows["greenhouse:b0:1"], now)
        self.assertIsNone(rows["greenhouse:b1:1"])
        self.assertIsNone(rows["greenhouse:b2:1"])
        self.assertIsNone(rows["greenhouse:b0:seen"])
        self.assertIsNone(rows["greenhouse:excluded:1"])
        self.assertEqual(rows[workday + ":1"], now)

    def test_close_missing_is_scoped_to_successful_boards(self):
        now = datetime(2026, 11, 25, tzinfo=timezone.utc)
        db.upsert_jobs([
            self.job(),
            self.job(id="greenhouse:other:2", company="Other"),
            self.job(id="simplify:3", source="simplify", company="FeedCo"),
            self.job(id="greenhouse:acme:4", title="Still open"),
        ], now)
        db.close_missing_jobs({"greenhouse:acme"}, {"greenhouse:acme:4"}, now)
        with psycopg.connect(TEST_URL) as conn:
            self.assertIsNone(conn.execute("select closed_at from public.jobs where id = %s",
                                           ("greenhouse:acme:123",)).fetchall()[0][0])
        db.close_missing_jobs({"greenhouse:acme"}, {"greenhouse:acme:4"}, now + timedelta(hours=24))
        with psycopg.connect(TEST_URL) as conn:
            rows = dict(conn.execute("select id, closed_at from public.jobs").fetchall())
        self.assertEqual(rows["greenhouse:acme:123"], now + timedelta(hours=24))
        self.assertIsNone(rows["greenhouse:other:2"])
        self.assertIsNone(rows["simplify:3"])
        self.assertIsNone(rows["greenhouse:acme:4"])

    def test_board_reappearance_resets_grace_and_failed_fetch_cannot_confirm(self):
        now = datetime(2026, 11, 25, tzinfo=timezone.utc)
        job = self.job()
        db.upsert_jobs([job], now)
        source = {"greenhouse:acme"}
        db.close_missing_jobs(source, set(), now)
        db.close_missing_jobs(source, {job["id"]}, now + timedelta(hours=20))
        db.close_missing_jobs(source, set(), now + timedelta(hours=25))
        db.close_missing_jobs(set(), set(), now + timedelta(hours=51))
        with psycopg.connect(TEST_URL) as conn:
            self.assertIsNone(conn.execute("select closed_at from public.jobs where id = %s", (job["id"],)).fetchall()[0][0])
        db.close_missing_jobs(source, set(), now + timedelta(hours=52))
        with psycopg.connect(TEST_URL) as conn:
            self.assertEqual(conn.execute("select closed_at from public.jobs where id = %s", (job["id"],)).fetchall()[0][0], now + timedelta(hours=52))

    def test_successful_feed_closes_missing_and_guards_large_drops(self):
        now = datetime(2026, 11, 25, tzinfo=timezone.utc)
        jobs = [self.job(id=f"simplify:{i}", source="simplify") for i in range(4)]
        db.upsert_jobs(jobs, now)
        db.close_missing_feed_jobs({"simplify": {"simplify:0"}}, now)
        with psycopg.connect(TEST_URL) as conn:
            self.assertEqual(conn.execute("select count(*) from public.jobs where closed_at is not null").fetchall()[0][0], 0)
        db.close_missing_feed_jobs({"simplify": set()}, now)
        with psycopg.connect(TEST_URL) as conn:
            self.assertEqual(conn.execute("select count(*) from public.jobs where closed_at is not null").fetchall()[0][0], 0)
        partial = {"simplify": {"simplify:0", "simplify:1"}}
        db.close_missing_feed_jobs(partial, now)
        db.close_missing_feed_jobs(partial, now + timedelta(hours=23, minutes=59))
        with psycopg.connect(TEST_URL) as conn:
            self.assertEqual(conn.execute("select count(*) from public.jobs where closed_at is not null").fetchall()[0][0], 0)
        db.close_missing_feed_jobs(partial, now + timedelta(hours=24))
        with psycopg.connect(TEST_URL) as conn:
            closed = {row[0] for row in conn.execute("select id from public.jobs where closed_at is not null")}
        self.assertEqual(closed, {"simplify:2", "simplify:3"})

    def test_usajobs_expirations_and_missing_jobs_share_the_drop_guard(self):
        now = datetime(2026, 12, 31, tzinfo=timezone.utc)
        ids = [f"usajobs:{i}" for i in range(5)]
        db.upsert_jobs([self.job(id=job_id, source="usajobs") for job_id in ids], now)

        def closed():
            with psycopg.connect(TEST_URL) as conn:
                return dict(conn.execute("select id, closed_at from public.jobs where closed_at is not null"))

        inactive = {"usajobs": {ids[1]}}
        db.close_missing_feed_jobs({"usajobs": {ids[0]}}, now, inactive)
        self.assertEqual(closed(), {})
        db.close_missing_feed_jobs({}, now + timedelta(minutes=30), inactive)
        self.assertEqual(closed(), {})

        retained = {"usajobs": {ids[0], ids[2]}}
        first_complete = now + timedelta(hours=1)
        db.close_missing_feed_jobs(retained, first_complete, inactive)
        self.assertEqual(closed(), {ids[1]: first_complete})
        confirmed = first_complete + timedelta(hours=24)
        db.close_missing_feed_jobs(retained, confirmed, inactive)
        self.assertEqual(closed(), {ids[1]: first_complete, ids[3]: confirmed, ids[4]: confirmed})

    def test_reappearance_resets_grace_and_failed_fetch_cannot_confirm(self):
        now = datetime(2026, 11, 25, tzinfo=timezone.utc)
        ids = {"vanshb03:1", "vanshb03:2"}
        db.upsert_jobs([self.job(id=i, source="vanshb03") for i in ids], now)
        partial = {"vanshb03": {"vanshb03:1"}}
        db.close_missing_feed_jobs(partial, now)
        db.close_missing_feed_jobs({"vanshb03": ids}, now + timedelta(hours=20))
        db.close_missing_feed_jobs(partial, now + timedelta(hours=25))
        db.close_missing_feed_jobs({}, now + timedelta(hours=51))
        with psycopg.connect(TEST_URL) as conn:
            self.assertIsNone(conn.execute("select closed_at from public.jobs where id='vanshb03:2'").fetchall()[0][0])
        db.close_missing_feed_jobs(partial, now + timedelta(hours=52))
        with psycopg.connect(TEST_URL) as conn:
            self.assertIsNotNone(conn.execute("select closed_at from public.jobs where id='vanshb03:2'").fetchall()[0][0])

    def test_raw_presence_keeps_old_and_filtered_jobs_and_only_closes_explicit_inactive_immediately(self):
        import time
        import watcher
        now = datetime(2026, 11, 25, tzinfo=timezone.utc)
        ids = ("old", "filtered", "removed", "inactive")
        db.upsert_jobs([self.job(id=f"simplify:{i}", source="simplify") for i in ids], now)
        raw = [
            {"id": "old", "active": True, "date_posted": time.time() - 30 * 86400},
            {"id": "filtered", "active": True, "title": "Marketing", "date_posted": time.time()},
            {"id": "inactive", "active": False},
        ]
        cfg = {"simplify": {"enabled": True, "url": "feed", "max_age_days": 14},
               "include_keywords": ["software"]}
        def fetch(*args, **kwargs):
            watcher.SOURCE_HEALTH["feed"] = {"ok": True}
            return raw
        watcher.SOURCE_HEALTH.clear()
        self.addCleanup(watcher.SOURCE_HEALTH.clear)
        with patch.object(watcher, "source_items", side_effect=fetch):
            result = watcher.discover(cfg)
        self.assertEqual(result, [])
        db.close_missing_feed_jobs(result.feed_present_ids, now, result.feed_inactive_ids)
        with psycopg.connect(TEST_URL) as conn:
            closed = {row[0] for row in conn.execute("select id from public.jobs where closed_at is not null")}
        self.assertEqual(closed, {"simplify:inactive"})

    def test_default_top_company_sync_replaces_table(self):
        db.sync_default_top_companies({
            "companies": [{"name": "Acme"}, {"name": "Beta"}],
            "simplify": {"company_keywords": ["Gamma", "Acme"]},
        })
        db.sync_default_top_companies({
            "companies": [{"name": "NewCo"}], "simplify": {"company_keywords": ["FeedCo"]},
        })
        with psycopg.connect(TEST_URL) as conn:
            names = {row[0] for row in conn.execute(
                "select name from public.default_top_companies"
            ).fetchall()}
        self.assertEqual(names, {"NewCo", "FeedCo"})

    def test_shortlink_cache_round_trip_keeps_health_separate(self):
        cache: state_db.ShortlinkState = {"links": {"1Im": {"url": "https://jobs.example/posting/123"},
                           "failed": {"retry_at": 12345}}, "retry_at": 54321}
        self.assertEqual(state_db.load_shortlinks(), {})
        state_db.save_health({"matching_jobs": 12})
        state_db.save_shortlinks(cache)
        self.assertEqual(state_db.load_shortlinks(), cache)
        self.assertEqual(state_db.load_health(), {"matching_jobs": 12})

    def test_shortlink_parts_import_once_and_pick_up_an_old_writer(self):
        first = {"a": {"url": "https://jobs.example/a"}, "b": {"retry_at": 9}}
        state_db.save_shortlinks({"links": first, "retry_at": 60})
        pending = state_db.ShortlinkImport()
        self.assertEqual(state_db.load_shortlink_parts({"a"}, pending), {"links": {"a": first["a"]}, "retry_at": 60})
        with patch.object(state_db, "decompress_json", side_effect=AssertionError("legacy read repeated")):
            self.assertEqual(state_db.load_shortlink_parts({"b", "absent"}, pending),
                             {"links": {"b": first["b"]}, "retry_at": 60})
        state_db.save_shortlink_parts({"links": {"c": {"url": "https://jobs.example/c"}}, "retry_at": 120}, pending)
        with patch.object(state_db, "decompress_json", side_effect=AssertionError("legacy re-imported")):
            self.assertEqual(state_db.load_shortlink_parts({"b"}, state_db.ShortlinkImport()),
                             {"links": {"b": first["b"]}, "retry_at": 120})
        # An old version can read and overwrite the legacy document after the import.
        self.assertEqual(state_db.load_shortlinks(), {"links": first, "retry_at": 60})
        state_db.save_shortlinks({"links": {"d": {"url": "https://jobs.example/d"}, "a": {"retry_at": 180}},
                                  "retry_at": 90})
        pending = state_db.ShortlinkImport()
        self.assertEqual(state_db.load_shortlink_parts({"a", "b", "c", "d"}, pending),
                         {"links": {**first, "c": {"url": "https://jobs.example/c"},
                                    "d": {"url": "https://jobs.example/d"}}, "retry_at": 120})
        state_db.save_shortlink_parts({}, pending)
        self.assertEqual(state_db.load_shortlink_parts({"d"}, state_db.ShortlinkImport()),
                         {"links": {"d": {"url": "https://jobs.example/d"}}, "retry_at": 120})

    def test_shortlink_parts_restart_an_interrupted_import(self):
        entry: state_db.ShortlinkEntry = {"url": "https://jobs.example/a"}
        state_db.save_shortlinks({"links": {"a": entry, "b": {"retry_at": 9}}})
        state_db.save_shortlink_parts({"links": {"a": entry}}, state_db.ShortlinkImport())
        pending = state_db.ShortlinkImport()
        state_db.load_shortlink_parts({"b"}, pending)
        merge = state_db._merge_shortlink_parts

        def interrupted(conn, values):
            merge(conn, values)
            raise RuntimeError("interrupted after copying rows")

        with patch.object(state_db, "_merge_shortlink_parts", side_effect=interrupted):
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                state_db.save_shortlink_parts({}, pending)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select key from public.state_parts").fetchall(), [("a",)])
        pending = state_db.ShortlinkImport()
        expected = {"links": {"a": entry, "b": {"retry_at": 9}}}
        self.assertEqual(state_db.load_shortlink_parts({"a", "b"}, pending), expected)
        state_db.save_shortlink_parts({}, pending)
        self.assertEqual(state_db.load_shortlink_parts({"a", "b"}, state_db.ShortlinkImport()), expected)

    def test_shortlink_parts_writes_only_changed_keys(self):
        link: state_db.ShortlinkEntry = {"url": "https://jobs.example/a"}
        state_db.save_shortlink_parts({"links": {"a": link, "b": {"retry_at": 9}}, "retry_at": 20},
                                      state_db.ShortlinkImport())
        with db.connect() as conn:
            before = dict(conn.execute("select key, xmin::text from public.state_parts"))
        state_db.save_shortlink_parts({"links": {"a": link, "b": {"retry_at": 10}}, "retry_at": 15},
                                      state_db.ShortlinkImport())
        with db.connect() as conn:
            after = dict(conn.execute("select key, xmin::text from public.state_parts"))
        self.assertEqual({key for key in before if before[key] != after[key]}, {"b"})
        self.assertEqual(state_db.load_shortlink_parts({"b"}, state_db.ShortlinkImport()),
                         {"links": {"b": {"retry_at": 10}}, "retry_at": 20})

    def test_backfill_preserves_tracker_attachment(self):
        from job_utils import job_identity

        now = datetime.now(timezone.utc)
        user = "00000000-0000-4000-8000-000000000102"
        original = self.job(id="vanshb03:dismissed", source="vanshb03", url="https://go.vansh.nyc/dismissed")
        resolved = {**original, "url": "https://jobs.example/posting/dismissed"}
        db.upsert_jobs([original], now)
        with db.connect() as conn:
            conn.execute("insert into auth.users (id) values (%s)", (user,))
            conn.execute("insert into public.user_jobs (user_id, job_id, notes) values (%s, %s, 'Keep')",
                         (user, original["id"]))
        try:
            urls = {original["id"]: original["url"]}
            self.assertEqual(db.update_resolved_job_urls([resolved], urls), 1)
            self.assertEqual(db.update_resolved_job_urls([resolved], urls), 0)
            with db.connect() as conn:
                self.assertEqual(conn.execute("""select j.identity, t.notes from public.user_jobs t
                                                 join public.jobs j on j.id = t.job_id where t.user_id = %s""",
                                              (user,)).fetchall(), [(job_identity(resolved), "Keep")])
        finally:
            with db.connect() as conn:
                conn.execute("delete from auth.users where id = %s", (user,))

    def test_backfill_updates_identity_without_reopening_or_redating_jobs(self):
        now = datetime.now(timezone.utc)
        recent = self.job(id="vanshb03:recent", source="vanshb03",
                          url="https://go.vansh.nyc/1Im")
        closed = self.job(id="vanshb03:closed", source="vanshb03",
                          url="https://go.vansh.nyc/2Im")
        old = self.job(id="vanshb03:old", source="vanshb03", url="https://go.vansh.nyc/old")
        other = self.job(id="simplify:other", source="simplify", url="https://go.vansh.nyc/other")
        db.upsert_jobs([recent, closed, other], now - timedelta(days=1))
        db.upsert_jobs([old], now - timedelta(days=46))
        with psycopg.connect(TEST_URL) as conn:
            conn.execute("update public.jobs set closed_at = %s where id = %s", (now, closed["id"]))
            before = conn.execute("select id, first_seen, last_seen, closed_at from public.jobs order by id").fetchall()
        jobs = db.load_unresolved_vansh_jobs(now)
        self.assertEqual({j["id"] for j in jobs}, {recent["id"], closed["id"]})
        originals = {j["id"]: j["url"] for j in jobs}
        for j in jobs:
            j["url"] = "https://boards.greenhouse.io/acme/jobs/123"
        db.update_resolved_job_urls(jobs, originals)
        with psycopg.connect(TEST_URL) as conn:
            after = conn.execute("select id, first_seen, last_seen, closed_at from public.jobs order by id").fetchall()
            updated = conn.execute("select identity, url from public.jobs where id = %s", (recent["id"],)).fetchone()
        self.assertEqual(after, before)
        self.assertEqual(updated, ("greenhouse:123", "https://boards.greenhouse.io/acme/jobs/123"))
        self.assertEqual(db.load_unresolved_vansh_jobs(now), [])

    def test_health_value_round_trip(self):
        health = {
            "last_completed_scan": 1795564800.0,
            "matching_jobs": 18,
            "new_jobs": 2,
            "successful_sources": 1,
            "failed_sources": 1,
            "stale_failed_sources": 0,
            "sources": {"https://example.invalid": {"ok": False, "error": "Timeout"}},
        }
        self.assertEqual(state_db.load_health(), {})
        state_db.save_health(health)
        self.assertEqual(state_db.load_health(), health)


@unittest.skipUnless(TEST_URL, "set TEST_DATABASE_URL to run Postgres tests")
class AccountSafeguardsDatabaseTests(unittest.TestCase):
    stale_user = "00000000-0000-0000-0000-000000000601"
    other_user = "00000000-0000-0000-0000-000000000602"
    cap_user = "00000000-0000-0000-0000-000000000603"

    @classmethod
    def setUpClass(cls):
        root = Path(__file__).resolve().parents[1]
        migrations = root / "supabase/migrations"
        safeguards = migrations / "20261230000100_account_safeguards.sql"
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("drop schema if exists public cascade")
            conn.execute("create schema public")
            conn.execute("drop schema if exists auth cascade")
            conn.execute("drop role if exists anon")
            conn.execute("drop role if exists authenticated")
            conn.execute("drop role if exists service_role")
            conn.execute((root / "supabase/tests/local_auth_stub.sql").read_bytes())
            for migration in sorted(migrations.glob("*.sql")):
                if migration < safeguards:
                    with conn.transaction():
                        conn.execute(migration.read_bytes())
            conn.execute("insert into auth.users (id) values (%s), (%s), (%s)",
                         (cls.stale_user, cls.other_user, cls.cap_user))
            conn.execute("insert into auth.identities (user_id, provider, provider_id) "
                         "values (%s, 'discord', 'stale'), (%s, 'discord', 'current')",
                         (cls.stale_user, cls.other_user))
            conn.execute("delete from auth.identities where provider_id = 'stale'")
            with conn.transaction():
                conn.execute(safeguards.read_bytes())

    def test_discord_backfill_unlink_and_reassignment(self):
        with psycopg.connect(TEST_URL) as conn, conn.transaction(force_rollback=True):
            def discord(user):
                return conn.execute("select discord_user_id from public.profiles where user_id = %s",
                                    (user,)).fetchall()[0][0]

            self.assertIsNone(discord(self.stale_user))
            self.assertEqual(discord(self.other_user), "current")
            conn.execute("update auth.identities set user_id = %s where provider_id = 'current'", (self.stale_user,))
            self.assertIsNone(discord(self.other_user))
            self.assertEqual(discord(self.stale_user), "current")
            conn.execute("delete from auth.identities where provider_id = 'current'")
            self.assertIsNone(discord(self.stale_user))
            conn.execute("insert into auth.identities (user_id, provider, provider_id) values (%s, 'discord', 'current')",
                         (self.other_user,))
            self.assertEqual(discord(self.other_user), "current")
            # Deleting an account cascades through both tables with the trigger in place.
            conn.execute("delete from auth.users where id = %s", (self.other_user,))
            self.assertIsNone(conn.execute("select 1 from public.profiles where user_id = %s",
                                           (self.other_user,)).fetchone())

    def test_concurrent_company_overrides_stop_at_500(self):
        insert = "insert into public.user_top_company_overrides values (%s, %s, 'add')"
        with psycopg.connect(TEST_URL, autocommit=True) as first, psycopg.connect(TEST_URL, autocommit=True) as second:
            first.execute("insert into public.user_top_company_overrides "
                          "select %s, 'company-' || i, 'add' from generate_series(1, 499) i", (self.cap_user,))
            for conn in (first, second):
                conn.execute("set role authenticated")
                conn.execute("select set_config('request.jwt.claim.sub', %s, false)", (self.cap_user,))
            second.execute("set statement_timeout = '5s'")
            second_pid = second.info.backend_pid

            with ThreadPoolExecutor(max_workers=1) as pool:
                with first.transaction():
                    first.execute(insert, (self.cap_user, "concurrent-one"))
                    pending = pool.submit(second.execute, insert, (self.cap_user, "concurrent-two"))
                    deadline = monotonic() + 3
                    while True:
                        self.assertFalse(pending.done(), "the second insert completed before the first committed")
                        blockers = first.execute("select pg_blocking_pids(%s)", (second_pid,)).fetchall()[0][0]
                        if first.info.backend_pid in blockers:
                            break
                        self.assertLess(monotonic(), deadline, "the second insert did not wait on the first")
                        sleep(0.01)
                with self.assertRaises(psycopg.errors.ProgramLimitExceeded):
                    pending.result(timeout=5)
            self.assertEqual(first.execute("select count(*) from public.user_top_company_overrides").fetchall()[0][0],
                             500)
            first.execute("insert into public.user_top_company_overrides values (%s, 'concurrent-one', 'remove') "
                          "on conflict (user_id, company) do update set action = excluded.action", (self.cap_user,))


@unittest.skipUnless(TEST_URL, "set TEST_DATABASE_URL to run Postgres tests")
class WorkdayResultsDatabaseTests(unittest.TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[1]
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("drop schema if exists public cascade")
            conn.execute("create schema public")
            conn.execute("drop schema if exists auth cascade")
            conn.execute("drop role if exists anon")
            conn.execute("drop role if exists authenticated")
            conn.execute("drop role if exists service_role")
            conn.execute((root / "supabase/tests/local_auth_stub.sql").read_bytes())
            for migration in sorted((root / "supabase/migrations").glob("*.sql")):
                with conn.transaction():
                    conn.execute(migration.read_bytes())

    def results(self):
        board = "nvidia/NVIDIAExternalCareerSite/wd5"
        path = "/job/US-CA-Santa-Clara/Software-Intern_JR1"
        return board, {"schema": 1, "fetched_at": datetime.now(timezone.utc).isoformat(), "boards": {board: {
            "ok": True, "error": None, "jobs": [{
                "id": f"workday:{board}:{path}", "title": "Software Intern", "location": "Santa Clara, CA",
                "url": f"https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite{path}",
                "posted_date": None}]}}}

    def test_round_trip_and_freshness(self):
        import workday_results
        board, data = self.results()
        workday_results.write_results_db(TEST_URL, data)
        self.assertEqual(workday_results.read_results_db(TEST_URL, [board])["boards"][board]["jobs"][0]["title"],
                         "Software Intern")
        with self.assertRaises(ValueError):
            workday_results.read_results_db(TEST_URL, [board], now=datetime.now(timezone.utc) + timedelta(hours=4))

    def test_laptop_role_public_privilege_allowlist(self):
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("set role workday_laptop")
            allowed = conn.execute("""
                with checked as (
                    select c.relname, p.privilege,
                           case when c.relkind = 'S' then has_sequence_privilege(c.oid, p.privilege)
                                else has_table_privilege(c.oid, p.privilege) end as relation_grant,
                           case when c.relkind <> 'S' and p.privilege in ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                                then has_any_column_privilege(c.oid, p.privilege)
                                else false end as column_grant
                      from pg_class c
                      join pg_namespace n on n.oid = c.relnamespace
                      cross join lateral unnest(
                        case when c.relkind = 'S' then array['SELECT', 'UPDATE', 'USAGE']
                             else array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
                                  || case when current_setting('server_version_num')::int >= 170000
                                          then array['MAINTAIN'] else array[]::text[] end
                        end
                      ) p(privilege)
                     where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
                )
                select relname, privilege, relation_grant from checked where relation_grant or column_grant
            """).fetchall()
            self.assertEqual(set(allowed), {
                ("workday_results", "SELECT", True),
                ("workday_results", "INSERT", True),
                ("workday_results", "UPDATE", True),
                ("workday_check_candidates", "SELECT", True),
                ("jobright_check_candidates", "SELECT", True),
                ("workday_link_candidates", "SELECT", True),
            })

            conn.execute("insert into public.workday_results (id, fetched_at, data) values (1, now(), '{}')")
            self.assertEqual(conn.execute("select id from public.workday_results").fetchall(), [(1,)])
            self.assertEqual(conn.execute("select board, id from public.workday_check_candidates").fetchall(), [])
            self.assertEqual(conn.execute("select id from public.jobright_check_candidates").fetchall(), [])
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                conn.execute("select count(*) from public.jobs")
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                conn.execute("select count(*) from public.state_docs")
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                conn.execute("delete from public.workday_results")

    def test_laptop_role_keeps_newest_results(self):

        import workday_results
        board, newer = self.results()
        checked_at = workday_results.parse_fetched_at(newer["fetched_at"])
        older = {**newer, "fetched_at": (checked_at - timedelta(minutes=1)).isoformat(),
                 "boards": {}}
        later = {**newer, "fetched_at": (checked_at + timedelta(seconds=1)).isoformat()}
        with psycopg.connect(TEST_URL) as conn:
            conn.execute("set role workday_laptop")
            with patch.object(workday_results, "_connect", return_value=nullcontext(conn)):
                workday_results.write_results_db(TEST_URL, newer)
                with self.assertRaisesRegex(ValueError, "not saved"):
                    workday_results.write_results_db(TEST_URL, older)
                self.assertEqual(workday_results.read_results_db(TEST_URL, [board]), newer)
                workday_results.write_results_db(TEST_URL, later)
                self.assertEqual(workday_results.read_results_db(TEST_URL, [board]), later)
                # The reader refuses a scan dated over 5 minutes ahead, so it must not replace a good one.
                ahead = {**newer, "fetched_at": (datetime.now(timezone.utc) + timedelta(minutes=8)).isoformat()}
                with self.assertRaisesRegex(ValueError, "not saved"):
                    workday_results.write_results_db(TEST_URL, ahead)
                self.assertEqual(workday_results.read_results_db(TEST_URL, [board]), later)
                # A row already stored by a wrong clock must not block the next good scan.
                conn.execute("update public.workday_results set fetched_at = %s", (ahead["fetched_at"],))
                workday_results.write_results_db(TEST_URL, later)
                self.assertEqual(workday_results.read_results_db(TEST_URL, [board]), later)
