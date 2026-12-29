import json
import os
import random
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import psycopg

import db
import pipeline
import state_db
import watcher


TEST_URL = os.environ.get("TEST_DATABASE_URL")


class CountingCursor(psycopg.Cursor):
    """Count result tuples buffered by libpq, even when Python never fetches them."""

    def execute(self, *args, **kwargs):
        super().execute(*args, **kwargs)
        self.connection.returned_rows += self.pgresult.ntuples
        return self


def reference_feed_scan(source, jobs, state, now, present, inactive, excluded, live,
                        checked_at, grace_days):
    """The original Python feed closure decisions for one source."""
    if not present and not inactive:
        return state
    state = state if state is not None else {}
    stamp = now.timestamp()
    if state.get("checked_at", 0) >= stamp:
        return state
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
    live = live if source == "jobright" else set()
    pending = {}
    for job_id in previous.keys() - present:
        since = state.get("missing", {}).get(job_id, stamp)
        if previous[job_id].timestamp() > since:
            since = stamp
        if job_id in live and checked_at is not None:
            since = max(since, min(stamp, checked_at.timestamp()))
        if job_id not in live and (job_id in inactive or stamp - since >= grace):
            if previous[job_id] <= now:
                jobs[job_id] = (previous[job_id], now)
        else:
            pending[job_id] = since
    return {"checked_at": stamp, "missing": pending}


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

    def execute(self, statement, params=()):
        self.statements.append(statement)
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
        elif "as sightings" in statement:
            now, ids, sightings = params
            for job_id, sighting in zip(ids, sightings):
                last_seen, closed = self.jobs[job_id]
                if closed is None and last_seen == sighting:
                    self.jobs[job_id] = (last_seen, now)
        elif "update public.jobs" in statement:
            now, close, cutoff = params
            for job_id, (last_seen, closed) in list(self.jobs.items()):
                if closed is None and job_id in close and last_seen <= cutoff:
                    self.jobs[job_id] = (last_seen, now)
        elif "update public.state_docs" in statement:
            for row in params[0].obj:
                self.states[row["name"]] = row["value"]
        return []


class BoardClosureUnitTests(unittest.TestCase):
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
        self.assertEqual(self.conn.jobs[self.job_id][1], self.start + timedelta(hours=27))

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
            conn.execute((root / "supabase/tests/local_auth_stub.sql").read_text())
            conn.execute((root / "supabase/migrations/20261126000000_init.sql").read_text())

    @staticmethod
    def job(**changes):
        return {
            "id": "greenhouse:acme:123", "company": "Acme", "title": "SWE Intern",
            "location": "Remote", "url": "https://boards.greenhouse.io/acme/jobs/123",
            "terms": ["Summer 2027"], "category": "Software", **changes,
        }

    def test_feed_closing_returns_only_checkpoint_gate_at_scale(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        ids = [f"simplify:{i}" for i in range(3000)]
        db.upsert_jobs([self.job(id=job_id) for job_id in ids], now - timedelta(days=3))
        db.close_missing_feed_jobs({"simplify": set(ids[1:])}, now - timedelta(days=1))
        with psycopg.connect(TEST_URL, cursor_factory=CountingCursor) as conn:
            conn.returned_rows = 0
            db.close_missing_feed_jobs({"simplify": set(ids[1:])}, now, conn=conn)
            self.assertLessEqual(conn.returned_rows, 3)
            self.assertEqual(conn.execute("select id from public.jobs where closed_at = %s",
                                          (now,)).fetchall(), [(ids[0],)])

    def test_feed_retention_guard_uses_raw_presence(self):
        now = datetime(2026, 12, 1, tzinfo=timezone.utc)
        ids = [f"simplify:{i}" for i in range(4)]
        present, excluded = {"simplify": set(ids)}, {"simplify": set(ids[:3])}
        with db.connect() as conn:
            db.upsert_jobs([self.job(id=i) for i in ids], now, conn=conn)
            db.close_missing_feed_jobs(present, now, title_excluded_ids=excluded, conn=conn)
            state, = conn.execute("select value from public.state_docs "
                                  "where name = 'missing-feed:simplify'").fetchone()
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
            state, = conn.execute("select value from public.state_docs "
                                  "where name = 'missing-feed:simplify'").fetchone()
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
            state, = conn.execute("select value from public.state_docs where name = %s",
                                  (f"missing-board:{board}",)).fetchone()
        self.assertEqual(state["missing"], {f"{board}:1": now.timestamp()})

    def test_board_closing_returns_only_absent_jobs_at_scale(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        # The established prefix rule also supports board names containing a colon.
        source = "greenhouse:acme:engineering"
        ids = [f"{source}:{i}" for i in range(3000)]
        db.upsert_jobs([self.job(id=job_id) for job_id in ids], now - timedelta(days=3))
        db.close_missing_jobs({source}, set(ids[1:]), now - timedelta(days=1))
        with patch.object(db, "connect", return_value=psycopg.connect(TEST_URL,
                                                                      cursor_factory=CountingCursor)) as connect:
            conn = connect.return_value
            conn.returned_rows = 0
            db.close_missing_jobs({source}, set(ids[1:]), now)
            self.assertEqual(conn.returned_rows, 2)  # checkpoint plus one absent job
        with db.connect() as conn:
            self.assertEqual(conn.execute("select id from public.jobs where closed_at = %s",
                                          (now,)).fetchall(), [(ids[0],)])

    def test_hourly_upsert_returns_only_new_rows_at_scale(self):
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        refreshed_at = now + timedelta(hours=1)
        jobs = [self.job(id=f"greenhouse:acme:{i}") for i in range(3000)]
        added = self.job(id="greenhouse:acme:new")
        db.upsert_jobs(jobs, now)
        with psycopg.connect(TEST_URL, cursor_factory=CountingCursor) as conn:
            conn.returned_rows = 0
            self.assertEqual(db.upsert_jobs([*jobs, added], refreshed_at, conn=conn), {added["id"]})
            self.assertEqual(conn.returned_rows, 1)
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
                with patch.object(db, "Jsonb", side_effect=RuntimeError("checkpoint failed")), \
                     self.assertRaisesRegex(RuntimeError, "checkpoint failed"):
                    db.close_missing_jobs(set(), {job["id"]}, sighting, workday_checked_at=sighting,
                                          workday_present_ids={job["id"]})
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
            closed_at, = conn.execute("select closed_at from public.jobs where id = %s", (job["id"],)).fetchone()
        self.assertEqual(closed_at, now)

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
            count = conn.execute("select count(*) from public.jobs").fetchone()[0]
        self.assertEqual(count, 1001)

    def test_last_seen_only_advances_after_one_hour_when_fields_are_unchanged(self):
        first = datetime(2026, 11, 25, tzinfo=timezone.utc)
        job = self.job()
        db.upsert_jobs([job], first)
        db.upsert_jobs([job], first + timedelta(minutes=59))
        with psycopg.connect(TEST_URL) as conn:
            recent = conn.execute("select last_seen from public.jobs where id = %s",
                                  (job["id"],)).fetchone()[0]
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
                                           ("greenhouse:acme:123",)).fetchone()[0])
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
            self.assertIsNone(conn.execute("select closed_at from public.jobs where id = %s", (job["id"],)).fetchone()[0])
        db.close_missing_jobs(source, set(), now + timedelta(hours=52))
        with psycopg.connect(TEST_URL) as conn:
            self.assertEqual(conn.execute("select closed_at from public.jobs where id = %s", (job["id"],)).fetchone()[0], now + timedelta(hours=52))

    def test_successful_feed_closes_missing_and_guards_large_drops(self):
        now = datetime(2026, 11, 25, tzinfo=timezone.utc)
        jobs = [self.job(id=f"simplify:{i}", source="simplify") for i in range(4)]
        db.upsert_jobs(jobs, now)
        db.close_missing_feed_jobs({"simplify": {"simplify:0"}}, now)
        with psycopg.connect(TEST_URL) as conn:
            self.assertEqual(conn.execute("select count(*) from public.jobs where closed_at is not null").fetchone()[0], 0)
        db.close_missing_feed_jobs({"simplify": set()}, now)
        with psycopg.connect(TEST_URL) as conn:
            self.assertEqual(conn.execute("select count(*) from public.jobs where closed_at is not null").fetchone()[0], 0)
        partial = {"simplify": {"simplify:0", "simplify:1"}}
        db.close_missing_feed_jobs(partial, now)
        db.close_missing_feed_jobs(partial, now + timedelta(hours=23, minutes=59))
        with psycopg.connect(TEST_URL) as conn:
            self.assertEqual(conn.execute("select count(*) from public.jobs where closed_at is not null").fetchone()[0], 0)
        db.close_missing_feed_jobs(partial, now + timedelta(hours=24))
        with psycopg.connect(TEST_URL) as conn:
            closed = {row[0] for row in conn.execute("select id from public.jobs where closed_at is not null")}
        self.assertEqual(closed, {"simplify:2", "simplify:3"})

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
            self.assertIsNone(conn.execute("select closed_at from public.jobs where id='vanshb03:2'").fetchone()[0])
        db.close_missing_feed_jobs(partial, now + timedelta(hours=52))
        with psycopg.connect(TEST_URL) as conn:
            self.assertIsNotNone(conn.execute("select closed_at from public.jobs where id='vanshb03:2'").fetchone()[0])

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
        cache = {"links": {"1Im": {"url": "https://jobs.example/posting/123"},
                           "failed": {"retry_at": 12345}}, "retry_at": 54321}
        self.assertEqual(state_db.load_shortlinks(), {})
        state_db.save_health({"matching_jobs": 12})
        state_db.save_shortlinks(cache)
        self.assertEqual(state_db.load_shortlinks(), cache)
        self.assertEqual(state_db.load_health(), {"matching_jobs": 12})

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
            conn.execute((root / "supabase/tests/local_auth_stub.sql").read_text())
            for name in ("20261126000000_init.sql", "20261129000000_workday_results.sql"):
                conn.execute((root / "supabase/migrations" / name).read_text())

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

    def test_laptop_role_can_only_touch_workday_results(self):
        board, data = self.results()
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("set role workday_laptop")
            conn.execute("insert into public.workday_results (id, fetched_at, data) values (1, now(), '{}')")
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                conn.execute("select count(*) from public.jobs")
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                conn.execute("select count(*) from public.state_docs")
            with self.assertRaises(psycopg.Error):
                conn.execute("delete from public.workday_results")

    def test_laptop_role_keeps_newest_results(self):
        from contextlib import nullcontext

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
