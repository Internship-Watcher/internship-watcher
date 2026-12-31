from contextlib import contextmanager, redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
from io import StringIO
import json
import unittest
from unittest.mock import MagicMock, Mock, patch

import psycopg

import pipeline
import shortlinks
import watcher
import db
import workday_results
from jobright_fixture import jobright_readme, jobright_rows
from test_workday_handoff import BOARD, CFG, COMPANY, sample


class FeedClosureEligibilityTests(unittest.TestCase):
    def test_empty_or_stale_feed_skips_job_writes(self):
        now = datetime(2026, 12, 1, tzinfo=timezone.utc)
        conn = MagicMock()
        db.close_missing_feed_jobs({}, now, conn=conn)
        db.close_missing_feed_jobs({"jobright": set()}, now, conn=conn)
        conn.execute.assert_not_called()

        conn.execute.return_value.fetchone.return_value = (False,)
        db.close_missing_feed_jobs({"jobright": {"jobright:present"}}, now, conn=conn)
        insert, lock = conn.execute.call_args_list
        self.assertIn("insert into public.state_docs", insert.args[0])
        self.assertIn("for update", lock.args[0])

    def test_passes_raw_coverage_and_retains_only_nonexcluded_presence(self):
        now = datetime(2026, 12, 1, tzinfo=timezone.utc)
        present, excluded, inactive = "simplify:present", "simplify:excluded", "simplify:inactive"
        for raw in ({present, excluded}, set()):
            conn = MagicMock()
            conn.execute.return_value.fetchone.return_value = (True,)
            db.close_missing_feed_jobs(
                {"simplify": raw}, now, {"simplify": {inactive}},
                title_excluded_ids={"simplify": {excluded}}, conn=conn,
            )
            _, _, write = conn.execute.call_args_list
            params = write.args[1]
            self.assertEqual({i for i, flag in zip(params["ids"], params["retained"]) if flag},
                             raw | {inactive})
            self.assertEqual({i for i, flag in zip(params["ids"], params["present"]) if flag},
                             raw - {excluded})
            self.assertEqual({i for i, flag in zip(params["ids"], params["inactive"]) if flag},
                             {inactive})

    def test_partial_jobright_repo_cannot_supply_closure_snapshot(self):
        cfg = {"jobright": {"repos": ["one", "two"]}}
        with patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(watcher.requests, "get", side_effect=[
                 Mock(status_code=200, headers={}, text=jobright_readme(jobright_rows(100))),
                 Mock(status_code=200, headers={}, text=jobright_readme(jobright_rows(19))),
             ]):
            self.assertIsNone(watcher.fetch_jobright(cfg).present_ids)
            complete, incomplete = watcher.SOURCE_HEALTH.values()
            self.assertTrue(complete["ok"])
            self.assertFalse(incomplete["ok"])
            self.assertEqual(incomplete["error"], "Incomplete Jobright snapshot (19 distinct valid rows)")

    def test_jobright_rejects_incomplete_table_structure(self):
        cfg = {"jobright": {"repos": ["r"]}}
        rows = jobright_rows(101)
        whole = jobright_readme(rows[:100])
        cases = {
            "missing header": whole.split("\n", 2)[2],
            "marker before last row": whole + "\n" + rows[-1],
            "marker outside a comment": whole.replace("<!-- TABLE_END -->", "TABLE_END"),
            "row without a job link": jobright_readme([*rows[:100], "| malformed | broken |"]),
            "duplicate row": jobright_readme([*rows[:100], rows[0]]),
        }
        for case, readme in cases.items():
            with self.subTest(case=case), patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
                 patch.object(watcher.requests, "get", return_value=Mock(status_code=200, headers={}, text=readme)):
                self.assertIsNone(watcher.fetch_jobright(cfg).present_ids)
                self.assertFalse(next(iter(watcher.SOURCE_HEALTH.values()))["ok"])


class FeedClosingPipelineTests(unittest.TestCase):
    def test_live_checks_refresh_only_stored_jobs_matching_current_filters(self):
        from datetime import datetime, timezone

        now = datetime(2026, 12, 29, tzinfo=timezone.utc)
        jobright = {"jobright:aa", "jobright:bb"}
        workday = {f"workday:example/Careers/wd5:/job/A/{i}" for i in (1, 2)}
        wd_good, wd_bad = sorted(workday)
        scan = watcher.DiscoveredJobs([], {}, {"jobright"}, workday_checked_at=now,
                                      jobright_checks=dict.fromkeys(jobright, "live"),
                                      workday_checks=dict.fromkeys(workday, "live"))
        cfg = {"companies": [], "title_exclude": ["Pharmacy"], "exclude_locations": ["Toronto"],
               "terms": ["Summer 2027"]}
        for title, location, terms in (("Pharmacy Intern", "Remote", ["Summer 2027"]),
                                       ("Software Intern", "Toronto", ["Summer 2027"]),
                                       ("Software Intern", "Remote", ["Fall 2027"])):
            with self.subTest(title=title, location=location, terms=terms):
                conn = MagicMock()
                conn.__enter__.return_value = conn
                def execute(sql, params=()):
                    if "select id, title, location, terms" in sql:
                        return MagicMock(fetchall=lambda: [
                            ("jobright:aa", "Software Intern", "Remote", ["Summer 2027"]),
                            (wd_good, "Software Intern", "Remote", ["Summer 2027"]),
                            ("jobright:bb", title, location, terms), (wd_bad, title, location, terms)])
                    if "from public.state_docs where name = %s for update" in sql:
                        return MagicMock(fetchone=lambda: (True,))
                    if "select name, value from public.state_docs" in sql:
                        return [(params[0][0], {"missing": dict.fromkeys(workday, 0)})]
                    if "set last_seen" in sql:
                        return [(job_id,) for job_id in params[2]]
                    return MagicMock()
                conn.execute.side_effect = execute
                with patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=json.dumps(cfg)), \
                     patch.object(watcher, "discover", return_value=scan), \
                     patch.object(watcher, "SOURCE_HEALTH", {}), \
                     patch.object(pipeline.state_db, "load_health", return_value={}), \
                     patch.object(pipeline.state_db, "save_health"), \
                     patch.object(pipeline.time, "time", return_value=now.timestamp()), \
                     patch.object(pipeline, "publish_monitor_health", return_value=True), \
                     patch.multiple(db, connect=lambda: conn, sync_default_top_companies=lambda cfg: None,
                                    refresh_feed_snapshot=lambda: None, read_data_summary=lambda now: {"open_jobs": 0}):
                    self.assertEqual(pipeline.main(), 0)
                queries = conn.execute.call_args_list
                refreshed = {job_id for c in queries if "set last_seen" in c.args[0] for job_id in c.args[1][2]}
                self.assertEqual(refreshed, {"jobright:aa", wd_good})
                lookup, = [c for c in queries if "select id, title, location, terms" in c.args[0]]
                self.assertEqual(set(lookup.args[1][0]), jobright | workday)
                feed, board = [c for c in queries if "set value =" in c.args[0]]
                timers = feed.args[1]
                self.assertEqual((set(timers["ids"]), timers["checked_at"]), (jobright, str(now.timestamp())))
                self.assertEqual(board.args[1][0].obj[0]["value"]["missing"], {})

    def test_successful_feed_snapshots_are_passed_for_closing(self):
        jobs = [
            {"id": "simplify:kept", "feed": "simplify"},
            {"id": "vanshb03:kept", "feed": "vanshb03"},
        ]
        scans = [watcher.DiscoveredJobs(jobs, {}, {"simplify", "vanshb03"}),
                 watcher.DiscoveredJobs(jobs[1:], {}, {"simplify"})]
        scans[0].feed_present_ids = {"simplify": {"simplify:kept", "simplify:filtered"},
                                     "vanshb03": {"vanshb03:kept"}}
        scans[0].feed_inactive_ids = {"simplify": {"simplify:closed"}}
        scans[1].feed_present_ids = {"simplify": {"simplify:filtered"}}
        cfg = {"companies": [], "simplify": {"enabled": True}, "jobright": {"missing_grace_days": 21}}
        with patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=json.dumps(cfg)), \
             patch.object(pipeline, "validate_config"), \
             patch.object(watcher, "discover", side_effect=scans), \
             patch.object(pipeline.state_db, "load_health", return_value={}), \
             patch.object(pipeline.state_db, "save_health"), \
             patch.object(pipeline.db, "sync_default_top_companies"), \
             patch.object(pipeline.db, "connect"), \
             patch.object(pipeline.db, 'refresh_feed_snapshot'), \
             patch.object(pipeline.db, "upsert_jobs", return_value=set()), \
             patch.object(pipeline.db, "close_missing_jobs"), \
             patch.object(pipeline.db, "close_missing_feed_jobs", create=True) as close:
            pipeline.main()
            pipeline.main()
        self.assertEqual(close.call_args_list[0].args[0], {"simplify": {"simplify:kept", "simplify:filtered"},
                                                        "vanshb03": {"vanshb03:kept"}})
        self.assertEqual(close.call_args_list[0].args[2], scans[0].feed_inactive_ids)
        self.assertEqual(close.call_args_list[0].kwargs["jobright_missing_grace_days"], 21)
        self.assertEqual(close.call_args_list[1].args[0], {"simplify": {"simplify:filtered"}})


class RawFeedPresenceTests(unittest.TestCase):
    def setUp(self):
        watcher.SOURCE_HEALTH.clear()
        self.addCleanup(watcher.SOURCE_HEALTH.clear)

    def test_bad_url_and_terms_are_quarantined_while_other_sources_sync(self):
        import time
        cfg = {"companies": [], "terms": ["Summer 2027"],
               "simplify": {"enabled": True, "url": "feed"},
               "vanshb03": {"enabled": True, "url": "other"}}
        def row(i, **fields):
            return {"id": i, "active": True, "date_posted": time.time(),
                    "company_name": "Acme", "title": "Software Intern", "locations": ["Remote"],
                    "url": "https://example.com/" + i, "terms": ["Summer 2027"], **fields}
        raw = [row("badurl", url="https://[broken"), row("badterms", terms=[2027]), row("good")]
        def get(url, **kwargs):
            return Mock(status_code=200, headers={}, json=lambda: raw if url == "feed" else [])
        with patch.object(watcher.requests, "get", side_effect=get):
            result = watcher.discover(cfg)
        self.assertEqual({j["id"] for j in result}, {"simplify:good"})
        self.assertNotIn("simplify", result.feed_present_ids)
        self.assertFalse(watcher.SOURCE_HEALTH["feed"]["ok"])
        self.assertIn("vanshb03", result.feeds)

    def test_json_feeds_quarantine_bad_locations_before_age_filtering(self):
        import time
        for source in ('simplify', 'vanshb03'):
            for age in (0, 30 * 86400):
                with self.subTest(source=source, age=age):
                    base = {"active": True, "title": "Software Intern", "url": "https://example.com/job"}
                    rows = [{**base, "id": "bad", "date_posted": time.time() - age, "locations": None},
                            {**base, "id": "good", "date_posted": time.time(), "locations": ["Remote"]}]
                    response = Mock(status_code=200, headers={}, json=lambda: rows)
                    with patch.object(watcher.requests, "get", return_value=response):
                        result = watcher.discover({"simplify": {"enabled": False},
                                                  source: {"enabled": True, "url": "feed"}})
                    self.assertEqual([job["id"] for job in result], [f"{source}:good"])
                    self.assertNotIn(source, result.feed_present_ids)
                    self.assertFalse(watcher.SOURCE_HEALTH["feed"]["ok"])

    def test_jobright_quarantines_db_invalid_rows_before_age_filtering(self):
        from datetime import datetime, timedelta, timezone

        cfg = {"simplify": {"enabled": False}, "jobright": {"enabled": True, "repos": ["r"]}}
        now = datetime.now(timezone.utc)
        row = "| **[Acme](https://acme.example)** | **[{}](https://jobright.ai/jobs/info/{})** | Remote | x | {} |"
        for age in (0, 30):
            with self.subTest(age=age):
                text = jobright_readme([row.format("Software Intern", "aa", now.strftime("%b %d")),
                                        row.format("Hardware Intern\ud800", "bb", (now - timedelta(days=age)).strftime("%b %d"))])
                with patch.object(watcher, "get_text", return_value=text), \
                     patch.object(watcher, "JOBRIGHT_MIN_ROWS_PER_REPO", 1):
                    result = watcher.discover(cfg)
                self.assertEqual([job["id"] for job in result], ["jobright:aa"])
                self.assertFalse(result.aged_feed_jobs)
                self.assertNotIn("jobright", result.feed_present_ids)
                self.assertFalse(next(iter(watcher.SOURCE_HEALTH.values()))["ok"])

    def test_simplify_raw_presence_ignores_filters_and_excludes_inactive(self):
        import time
        cfg = {"companies": [], "include_keywords": ["software"], "terms": ["Summer 2027"],
               "simplify": {"enabled": True, "url": "feed", "max_age_days": 14,
                            "company_keywords": ["Acme"]}}
        def listing(job_id, **fields):
            return {"id": job_id, "active": True, "is_visible": True,
                    "date_posted": time.time(), "company_name": "Acme", "title": "Software Intern",
                    "locations": ["Austin, TX"], "url": "https://example.com/" + job_id,
                    "terms": ["Summer 2027"], **fields}
        raw = [listing("old", date_posted=time.time() - 30 * 86400),
               listing("keyword", title="Hardware Intern"),
               listing("terms", terms=["Fall 2028"]),
               listing("company", company_name="Other"),
               listing("keep"), listing("inactive", active=False),
               listing("hidden", is_visible=False)]
        response = Mock(status_code=200, headers={}, json=lambda: raw)
        with patch.object(watcher.requests, "get", return_value=response):
            result = watcher.discover(cfg)
        self.assertEqual({j["id"] for j in result}, {"simplify:keep"})
        self.assertEqual(result.feed_present_ids["simplify"],
                         {"simplify:old", "simplify:keyword", "simplify:terms",
                          "simplify:company", "simplify:keep", "simplify:hidden"})
        self.assertEqual(result.feed_inactive_ids["simplify"], {"simplify:inactive"})
        self.assertNotIn("simplify:removed", result.feed_present_ids["simplify"])
        self.assertNotIn("simplify:inactive", result.feed_present_ids["simplify"])

    def test_invalid_status_blocks_closure_and_duplicate_active_wins(self):
        live = {"id": "a", "active": True}
        for bad in ({"id": "b"}, {"id": "b", "active": "false"}, {"id": "", "active": False}):
            self.assertEqual(watcher._feed_status_ids([live, bad], "simplify"), (None, None))
        self.assertEqual(watcher._feed_status_ids([live, {"id": "a", "active": False}], "simplify"),
                         ({"simplify:a"}, set()))

    def test_simplify_not_modified_has_no_raw_snapshot(self):
        cfg = {"simplify": {"enabled": True, "url": "feed"}}
        def fetch(*args, **kwargs):
            watcher.SOURCE_HEALTH["feed"] = {"ok": True}
            return watcher.NOT_MODIFIED
        with patch.object(watcher, "source_items", side_effect=fetch):
            result = watcher.discover(cfg)
        self.assertNotIn("simplify", result.feed_present_ids)

    def test_unparseable_jobright_listing_invalidates_raw_snapshot(self):
        cfg = {"simplify": {"enabled": False}, "jobright": {"enabled": True, "repos": ["r"]}}
        def fetch(url):
            watcher.SOURCE_HEALTH[url] = {"ok": True}
            return jobright_readme([*jobright_rows(20), "| malformed https://jobright.ai/jobs/info/def456 |"])
        with patch.object(watcher, "get_text", side_effect=fetch):
            result = watcher.discover(cfg)
        self.assertNotIn("jobright", result.feed_present_ids)

    def test_other_feeds_capture_raw_ids_before_age_filters(self):
        from datetime import datetime, timedelta, timezone
        import time
        old = {"id": "old", "active": True, "date_posted": time.time() - 30 * 86400}
        cfg = {"simplify": {"enabled": False}, "vanshb03": {"enabled": True, "url": "v"},
               "jobright": {"enabled": True, "repos": ["r"], "max_age_days": 7}}
        date = (datetime.now(timezone.utc) - timedelta(days=30)).strftime("%b %d")
        row = "| **[Acme](https://acme.example)** | **[SWE Intern](https://jobright.ai/jobs/info/abc123)** | Austin, TX | x | " + date + " |"
        def fetch_v(*args, **kwargs):
            watcher.SOURCE_HEALTH["v"] = {"ok": True}
            return [old]
        def fetch_j(url):
            watcher.SOURCE_HEALTH[url] = {"ok": True}
            return jobright_readme([row])
        with patch.object(watcher, "source_items", side_effect=fetch_v), patch.object(watcher, "get_text", side_effect=fetch_j), \
             patch.object(watcher, "JOBRIGHT_MIN_ROWS_PER_REPO", 1):
            result = watcher.discover(cfg)
        self.assertEqual(result.feed_present_ids, {"vanshb03": {"vanshb03:old"}, "jobright": {"jobright:abc123"}})

class FeedSnapshotTests(unittest.TestCase):
    @contextmanager
    def laptop_runs(self, *, jobright=False):
        cfg = {**CFG, "workday_source": "laptop", "include_keywords": ["intern"]}
        cfg["jobright"] = {"enabled": jobright, "repos": ["test"]}
        failed = {**COMPANY, "tenant": "failed", "name": "Failed board"}
        cfg["companies"] = [COMPANY, failed]
        fetched = datetime.now(timezone.utc) - timedelta(minutes=1)
        data = sample(fetched)
        data["boards"][BOARD].update(truncated=True, checks={f"workday:{BOARD}:/job/A/C": "removed"})
        failed_board = watcher.company_board(failed)
        data["boards"][failed_board] = {"ok": False, "error": "Unavailable", "jobs": []}
        saved = {}
        transfers = []
        clock = Mock(return_value=fetched + timedelta(minutes=1))
        conn = MagicMock()
        conn.__enter__.return_value = conn

        def select(sql, params=()):
            # The unchanged branch of the projection must return SQL NULL instead of data.
            stamp = datetime.fromisoformat(data["fetched_at"])
            unchanged = "case when fetched_at" in sql.lower() and params == (stamp,)
            if not unchanged:
                transfers.append(stamp)
            payload = None if unchanged else json.loads(json.dumps(data))
            return Mock(fetchone=lambda: (stamp, payload))

        def save(value, *, confirm=None):
            value = dict(value)
            ok = confirm is None or confirm()
            if not ok:
                value.pop("workday_processed", None)
            saved.clear()
            saved.update(value)
            return ok

        def read(*args, **kwargs):
            return read_results(*args, now=clock(), **kwargs)

        def forget(marker):
            if saved.get("workday_processed") == marker:
                saved.pop("workday_processed")

        conn.execute.side_effect = select
        discover = watcher.discover
        read_results = workday_results.read_results_db
        with self.pipeline_calls(cfg) as calls, \
             patch.object(pipeline.CONFIG_PATH.__class__, "read_text", side_effect=lambda: json.dumps(cfg)), \
             patch.object(watcher, "WORKDAY_RESULTS_LOADER", None), \
             patch.dict("os.environ", {"DATABASE_URL": "unused"}, clear=True), \
             patch.object(pipeline.state_db, "load_health", side_effect=lambda: dict(saved)), \
             patch.object(pipeline.state_db, "save_health", side_effect=save) as save_health, \
             patch.object(pipeline.state_db, "forget_workday_processed", side_effect=forget), \
             patch.object(workday_results, "_connect", return_value=conn), \
             patch.object(workday_results, "read_results_db", side_effect=read), \
             patch.object(pipeline.time, "time", side_effect=lambda: clock().timestamp()), \
             patch.object(pipeline.db, "read_data_summary",
                          side_effect=lambda now: {"open_jobs": 1, "open_jobs_by_source": {"workday": 1}}), \
             redirect_stdout(StringIO()) as output, redirect_stderr(StringIO()):
            watcher.discover.side_effect = discover
            yield Mock(cfg=cfg, data=data, saved=saved, transfers=transfers, calls=calls,
                       fetched=fetched, clock=clock, output=output, save=save_health)

    def test_unchanged_laptop_file_keeps_health_without_replaying_observations(self):
        with self.laptop_runs() as run:
            self.assertEqual(pipeline.main(), 0)
            before = dict(run.saved)
            self.assertEqual(run.calls.workday.call_count, 1)
            run.clock.return_value += timedelta(minutes=10)
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(run.transfers, [run.fetched])
            self.assertEqual(run.calls.workday.call_count, 1)
            self.assertEqual(run.calls.board.call_args.args[0:2], (set(), set()))
            for field in ("workday_present_ids", "workday_live_ids", "empty_board_sources"):
                self.assertEqual(run.calls.board.call_args.kwargs[field], set())
            self.assertIsNone(run.calls.board.call_args.kwargs["workday_checked_at"])
            self.assertEqual(list(run.calls.upsert.call_args.args[0]), [])
            self.assertEqual(run.saved["sources"], before["sources"])
            self.assertEqual(run.saved["data"]["open_jobs_by_source"], {"workday": 1})
            self.assertEqual(run.saved["successful_sources"], before["successful_sources"])
            self.assertEqual(run.saved["failed_sources"], before["failed_sources"])
            self.assertEqual(run.saved["matching_jobs"], before["matching_jobs"])
            self.assertEqual(run.output.getvalue().count("Sources: 2 OK, 0 failed"), 2)
            self.assertEqual(pipeline.publish_monitor_health.call_args.args[0]["sources"], before["sources"])

    def test_failed_laptop_run_downloads_again(self):
        for step in ("upsert", "refresh", "health", "monitor"):
            with self.subTest(step=step), self.laptop_runs() as run:
                target = {"upsert": run.calls.upsert, "refresh": run.calls.refresh,
                          "health": run.save, "monitor": pipeline.publish_monitor_health}[step]
                normal = target.side_effect
                target.side_effect = [False] if step == "monitor" else RuntimeError(step)
                self.assertEqual(pipeline.main(), 1)
                target.side_effect = normal
                self.assertEqual(pipeline.main(), 0)
                self.assertEqual(pipeline.main(), 0)
                self.assertEqual(run.transfers, [run.fetched, run.fetched])

    def test_failed_run_after_a_payload_skip_downloads_again(self):
        for step in ("refresh", "health"):
            with self.subTest(step=step), self.laptop_runs() as run:
                self.assertEqual(pipeline.main(), 0)
                target = run.calls.refresh if step == "refresh" else run.save
                normal = target.side_effect
                target.side_effect = RuntimeError(step)
                self.assertEqual(pipeline.main(), 1)
                self.assertEqual(run.transfers, [run.fetched])
                target.side_effect = normal
                self.assertEqual(pipeline.main(), 0)
                self.assertEqual(run.transfers, [run.fetched] * 2)

    def test_laptop_config_change_or_invalid_marker_downloads_again(self):
        with self.laptop_runs() as run:
            self.assertEqual(pipeline.main(), 0)
            run.cfg["include_keywords"] = ["software"]
            self.assertEqual(pipeline.main(), 0)
            run.saved["workday_processed"]["fetched_at"] = "invalid"
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(run.transfers, [run.fetched] * 3)

    def test_laptop_scan_ahead_of_runner_clock_is_retried(self):
        with self.laptop_runs() as run:
            url = watcher.board_url("workday", BOARD)
            run.clock.return_value = run.fetched - timedelta(minutes=1)
            self.assertEqual(pipeline.main(), 0)
            self.assertNotIn("raw_scan_at", run.saved["sources"][url])
            run.clock.return_value = run.fetched
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(run.saved["sources"][url]["raw_scan_at"], run.fetched.timestamp())
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(run.transfers, [run.fetched] * 2)

    def test_older_laptop_scan_downloads_again(self):
        with self.laptop_runs() as run:
            self.assertEqual(pipeline.main(), 0)
            older = run.fetched - timedelta(minutes=1)
            run.data["fetched_at"] = older.isoformat()
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(run.transfers, [run.fetched, older])

    def test_incomplete_jobright_retries_actionable_laptop_checks(self):
        with self.laptop_runs(jobright=True) as run:
            run.data["jobright_checks"] = {"jobright:a": "live", "jobright:b": "removed"}
            repo = "https://raw.githubusercontent.com/jobright-ai/test/master/README.md"

            def jobright(_cfg):
                watcher.SOURCE_HEALTH[repo] = {"ok": complete}
                return watcher.FeedJobs([], {"jobright:c"} if complete else None)

            complete = False
            with patch.object(watcher, "fetch_jobright", side_effect=jobright), \
                 patch.object(pipeline.db, "close_confirmed_jobright_jobs") as close:
                self.assertEqual(pipeline.main(), 0)
                close.assert_not_called()
                complete = True
                self.assertEqual(pipeline.main(), 0)
                self.assertEqual(close.call_args.args[0], run.data["jobright_checks"])
                self.assertEqual(pipeline.main(), 0)
                close.assert_called_once()
                self.assertEqual(run.transfers, [run.fetched] * 2)

    def test_laptop_file_expires_and_alerts_after_unchanged_run(self):
        with self.laptop_runs() as run:
            self.assertEqual(pipeline.main(), 0)
            run.clock.return_value += timedelta(minutes=10)
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(run.transfers, [run.fetched])
            expires = run.fetched + timedelta(hours=3)
            run.clock.return_value = expires
            self.assertEqual(pipeline.main(), 0)
            self.assertNotIn("workday", run.saved["data"]["open_jobs_by_source"])
            self.assertTrue(run.saved["sources"]["workday:laptop-results"]["skipped"])
            run.clock.return_value += timedelta(hours=12)
            self.assertEqual(pipeline.main(), 0)
            laptop = run.saved["sources"]["workday:laptop-results"]
            self.assertFalse(laptop["ok"])
            self.assertNotIn("skipped", laptop)
            self.assertEqual(laptop["laptop_unavailable_since"], expires.timestamp())
            self.assertEqual(run.saved["failed_sources"], 1)
            self.assertEqual(run.saved["stale_failed_sources"], 1)

    def test_short_whole_jobright_repo_is_healthy_and_supplies_closing_snapshot(self):
        cfg = {"simplify": {"enabled": False}, "jobright": {"enabled": True, "repos": ["short"]}}
        repo = "https://raw.githubusercontent.com/jobright-ai/short/master/README.md"
        readme = jobright_readme(jobright_rows(20))
        discover = watcher.discover
        with self.pipeline_calls(cfg) as calls, \
             patch.object(watcher.requests, "get", return_value=Mock(status_code=200, headers={}, text=readme)):
            watcher.discover.side_effect = discover
            self.assertEqual(pipeline.main(), 0)
            self.assertTrue(watcher.SOURCE_HEALTH[repo]["ok"])
            self.assertEqual(calls.feed.call_args.args[0], {"jobright": {f"jobright:{i:024x}" for i in range(20)}})

    def test_jobright_repo_without_end_marker_stays_degraded_without_failing_runs(self):
        import time

        cfg = {"simplify": {"enabled": False}, "jobright": {"enabled": True, "repos": ["partial"]}}
        readme = jobright_readme(jobright_rows(100), end=False)
        repo = "https://raw.githubusercontent.com/jobright-ai/partial/master/README.md"
        discover = watcher.discover
        now = time.time()
        saved = {}
        with self.pipeline_calls(cfg) as calls, \
             patch.object(watcher.requests, "get", return_value=Mock(status_code=200, headers={}, text=readme)), \
             patch.object(pipeline.time, "time", side_effect=lambda: now), \
             patch.object(pipeline.state_db, "load_health", side_effect=lambda: saved), \
             patch.object(pipeline.state_db, "save_health", side_effect=saved.update):
            watcher.discover.side_effect = discover
            self.assertEqual(pipeline.main(), 0)
            first = saved["sources"][repo].copy()
            now += 86400
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(len(calls.upsert.call_args.args[0]), 100)
            self.assertNotIn("jobright", calls.feed.call_args.args[0])
            self.assertFalse(first["ok"])
            self.assertEqual(first["error"], "Incomplete Jobright snapshot (100 distinct valid rows)")
            self.assertEqual(saved["sources"][repo]["failing_since"], first["failing_since"])

    def test_bad_greenhouse_rows_keep_good_rows_without_authorizing_closure(self):
        from psycopg import DataError

        url = watcher.board_url("greenhouse", "acme")
        rows = [{"id": "good", "title": "Software Intern"},
                {"id": 42, "title": 88}, {"id": "bad\0id", "title": "Software Intern"}]
        discover = watcher.discover
        for top in (False, True):
            cfg = {"simplify": {"enabled": False},
                   "companies": [{"ats": "greenhouse", "board": "acme", "name": "Acme", "top": top}],
                   "alert_channels": [{"roles": ["software"]}]}
            with self.subTest(top=top), self.pipeline_calls(cfg) as calls, \
                 patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
                 patch.object(watcher.requests, "get", return_value=MagicMock(
                     status_code=200, headers={}, json=lambda: {"jobs": rows})):
                watcher.discover.side_effect = discover
                def upsert(jobs, *args, **kwargs):
                    if any("\0" in job["id"] for job in jobs):
                        raise DataError("NUL in job ID")
                    return set()
                calls.upsert.side_effect = upsert
                self.assertEqual(pipeline.main(), 0)
                self.assertEqual({job["id"] for job in calls.upsert.call_args.args[0]}, {"greenhouse:acme:good"})
                self.assertEqual(calls.board.call_args.args[0], set())
                self.assertFalse(watcher.SOURCE_HEALTH[url]["ok"])

    def test_old_known_job_returns_but_unknown_or_filtered_rows_do_not_refresh(self):
        import time

        cfg = {"companies": [], "simplify": {"max_age_days": 7, "url": "feed"},
               "terms": ["Summer 2027"], "exclude_locations": ["Toronto"]}
        def row(job_id, **fields):
            return {"id": job_id, "active": True, "date_posted": time.time() - 9 * 86400,
                    "title": "Software Intern", "locations": ["Remote"], "terms": ["Summer 2027"],
                    "url": f"https://example.com/{job_id}", **fields}
        raw = [row("return"), row("never"), row("moved", locations=["Toronto"]),
               row("hidden", is_visible=False), row("season", terms=["Fall 2026"])]
        discover = watcher.discover
        with self.pipeline_calls(cfg) as calls, \
             patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(watcher.requests, "get", return_value=MagicMock(
                 status_code=200, headers={}, json=lambda: raw)), \
             patch.object(db, "load_known_job_ids", create=True, return_value={"simplify:return"}):
            watcher.discover.side_effect = discover
            self.assertEqual(pipeline.main(), 0)
        self.assertEqual({job["id"] for job in calls.upsert.call_args.args[0]}, {"simplify:return"})
        self.assertEqual(calls.feed.call_args.args[0]["simplify"], {f"simplify:{item['id']}" for item in raw})
        self.assertEqual(calls.feed.call_args.kwargs["eligible_ids"]["simplify"], {"simplify:return"})

    def test_malformed_status_cannot_reopen_closed_feed_job(self):
        for source in ("simplify", "vanshb03"):
            cfg = {"companies": [], "simplify": {"enabled": False},
                   source: {"enabled": True, "url": "feed"}}
            row = {"id": "abc", "active": True, "title": "Software Intern",
                   "company_name": "Acme", "locations": ["Remote"], "url": "https://example.com/job"}
            opened = set()
            job_id = f"{source}:abc"
            def close(present, now, inactive, **kwargs):
                opened.difference_update(inactive.get(source, set()))
            def upsert(jobs, *args, **kwargs):
                opened.update(job["id"] for job in jobs)
                return set()
            discover = watcher.discover
            with self.subTest(source=source), self.pipeline_calls(cfg) as calls, \
                 patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
                 patch.object(watcher.requests, "get", return_value=MagicMock(
                     status_code=200, headers={}, json=lambda: [row])), \
                 patch.object(db, "load_unresolved_vansh_jobs", return_value=[]), \
                 patch.object(pipeline.state_db, "load_shortlink_parts", return_value={}), \
                 patch.object(shortlinks, "resolve_jobs"), \
                 patch.object(db, "update_resolved_job_urls"):
                watcher.discover.side_effect = discover
                calls.feed.side_effect = close
                calls.upsert.side_effect = upsert
                pipeline.main()
                self.assertEqual(opened, {job_id})
                row["active"] = False
                pipeline.main()
                self.assertEqual(opened, set())
                for status in ({"active": "false"}, {"active": 1}, {"active": True, "is_visible": "false"}):
                    row.update(status)
                    self.assertEqual(pipeline.main(), 0)
                    self.assertEqual(opened, set())
                    self.assertFalse(watcher.SOURCE_HEALTH["feed"]["ok"])

    def test_fresh_live_jobright_check_is_passed_to_sql(self):
        close_missing = db.close_missing_feed_jobs
        live, unknown = 'jobright:1', 'jobright:2'
        with self.pipeline_calls() as calls:
            scan = watcher.discover.return_value
            scan.feed_present_ids = {'jobright': {'jobright:4'}}
            scan.jobright_checks = {live: 'live', unknown: 'unknown'}
            scan.workday_checked_at = datetime.now(timezone.utc)
            conn = calls.transaction.return_value.__enter__.return_value
            eligible = MagicMock(fetchall=lambda: [(live, 'Software Intern', 'Remote', [])])
            current = MagicMock(fetchone=lambda: (True,))
            conn.execute.side_effect = lambda sql, *args: eligible if 'select id, title' in sql else current
            calls.feed.side_effect = close_missing
            self.assertEqual(pipeline.main(), 0)
        params = conn.execute.call_args_list[-1].args[1]
        self.assertEqual({i for i, flag in zip(params["ids"], params["live"]) if flag}, {live})
        self.assertEqual(params["checked_at"], str(scan.workday_checked_at.timestamp()))
        self.assertEqual(params["grace"], 30 * 86400)

    def test_jobright_closure_database_error_does_not_abort_upsert(self):
        with self.pipeline_calls() as calls, redirect_stderr(StringIO()) as stderr:
            scan = watcher.discover.return_value
            scan.feed_present_ids = {"jobright": set()}
            scan.jobright_checks = {"jobright:abc": "removed"}
            connection = calls.transaction.return_value.__enter__.return_value
            connection.info.transaction_status = psycopg.pq.TransactionStatus.INTRANS
            with patch.object(pipeline.db, "close_confirmed_jobright_jobs",
                              side_effect=psycopg.errors.UndefinedTable("failed")):
                self.assertEqual(pipeline.main(), 0)
            calls.upsert.assert_called_once()
            connection.transaction.assert_called_once()
            self.assertEqual(len(stderr.getvalue().splitlines()), 1)

    def test_jobright_closure_error_that_aborts_the_transaction_fails_the_run(self):
        # A failed SAVEPOINT or ROLLBACK TO leaves the outer transaction aborted;
        # its COMMIT would silently roll back earlier closures, so fail instead.
        with self.pipeline_calls() as calls, redirect_stderr(StringIO()):
            scan = watcher.discover.return_value
            scan.feed_present_ids = {"jobright": set()}
            scan.jobright_checks = {"jobright:abc": "removed"}
            connection = calls.transaction.return_value.__enter__.return_value
            connection.info.transaction_status = psycopg.pq.TransactionStatus.INERROR
            with patch.object(pipeline.db, "close_confirmed_jobright_jobs",
                              side_effect=psycopg.OperationalError("savepoint failed")):
                self.assertEqual(pipeline.main(), 1)
            calls.upsert.assert_not_called()

    def test_jobright_connection_with_unknown_status_fails_the_run(self):
        with self.pipeline_calls() as calls, redirect_stderr(StringIO()):
            scan = watcher.discover.return_value
            scan.feed_present_ids = {"jobright": set()}
            scan.jobright_checks = {"jobright:abc": "removed"}
            connection = calls.transaction.return_value.__enter__.return_value
            connection.info.transaction_status = psycopg.pq.TransactionStatus.UNKNOWN
            with patch.object(pipeline.db, "close_confirmed_jobright_jobs",
                              side_effect=psycopg.OperationalError("connection lost")):
                self.assertEqual(pipeline.main(), 1)
            calls.upsert.assert_not_called()

    def test_default_config_uses_30_day_dedup_window(self):
        from pathlib import Path
        self.assertEqual(json.loads(Path("config.json").read_text())["dedup_days"], 30)

    @contextmanager
    def pipeline_calls(self, cfg=None):
        if cfg is None:
            cfg = {"companies": []}
        scan = watcher.DiscoveredJobs([], {}, set())
        scan.workday_checks = {"workday:board:job": "removed"}
        scan.workday_checked_at = 1
        calls = MagicMock()
        with patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=json.dumps(cfg)), \
             patch.object(pipeline, "validate_config"), patch.object(watcher, "discover", return_value=scan), \
             patch.object(pipeline.state_db, "load_health", return_value={}), patch.object(pipeline.state_db, "save_health"), \
             patch.object(pipeline.db, "sync_default_top_companies", calls.companies), \
             patch.object(pipeline.db, "connect", calls.transaction), \
             patch.object(pipeline.db, "upsert_jobs", calls.upsert), \
             patch.object(pipeline.db, "close_missing_feed_jobs", calls.feed), \
             patch.object(pipeline.db, "close_missing_jobs", calls.board), \
             patch.object(pipeline.db, "close_confirmed_workday_jobs", calls.workday), \
             patch.object(pipeline.db, "refresh_feed_snapshot", calls.refresh), \
             patch.object(pipeline.db, "read_data_summary", return_value={"open_jobs": 0}), \
             patch.object(pipeline, "publish_monitor_health", return_value=True):
            calls.upsert.return_value = set()
            yield calls

    def test_feed_closure_and_upsert_share_a_transaction_before_board_closures_and_refresh(self):
        with self.pipeline_calls() as calls:
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual([call[0] for call in calls.mock_calls],
                             ["companies", "transaction", "transaction().__enter__", "feed", "upsert",
                              "transaction().__exit__", "board", "workday", "refresh"])
            connection = calls.transaction.return_value.__enter__.return_value
            self.assertIs(calls.feed.call_args.kwargs["conn"], connection)
            self.assertIs(calls.upsert.call_args.kwargs["conn"], connection)

    def test_refresh_failure_fails_the_sync(self):
        with self.pipeline_calls() as calls, redirect_stderr(StringIO()) as stderr:
            calls.refresh.side_effect = RuntimeError("refresh failed")
            self.assertEqual(pipeline.main(), 1)
            self.assertIn("refresh failed", stderr.getvalue())

    def test_refresh_attempted_after_first_or_later_write_fails(self):
        for write in ("companies", "workday"):
            with self.subTest(write=write), self.pipeline_calls() as calls, redirect_stderr(StringIO()) as stderr:
                getattr(calls, write).side_effect = RuntimeError("write failed")
                calls.refresh.side_effect = RuntimeError("refresh failed")
                self.assertEqual(pipeline.main(), 1)
                calls.refresh.assert_called_once_with()
                self.assertIn("write failed", stderr.getvalue())
                self.assertIn("refresh failed", stderr.getvalue())

    def test_failed_read_before_first_write_skips_refresh(self):
        with self.pipeline_calls({"companies": [], "vanshb03": {"enabled": True}}) as calls, \
             patch.object(pipeline.state_db, "load_shortlink_parts", side_effect=RuntimeError("read failed")), \
             redirect_stderr(StringIO()) as stderr:
            watcher.discover.return_value.append({"id": "vanshb03:new", "url": "https://go.vansh.nyc/new"})
            self.assertEqual(pipeline.main(), 1)
            calls.refresh.assert_not_called()
            self.assertIn("read failed", stderr.getvalue())
