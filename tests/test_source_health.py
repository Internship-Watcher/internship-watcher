import copy
import unittest
from unittest.mock import Mock, patch

import watcher
import workday_fetch
import workday_results

from source_health import (LAPTOP_RESULTS_ALERT_AFTER, MAX_STALE_SOURCES,
                           SOURCE_ALERT_AFTER, build_health,
                           health_exit_code, health_summary)


class SourceHealthTests(unittest.TestCase):
    def health(self, sources, previous=None, **overrides):
        return build_health(sources, previous or {}, **{
            "now": SOURCE_ALERT_AFTER + 100,
            "matching_jobs": 2, "new_jobs": 1,
            "pending_deliveries": 0, "sync_error": None, **overrides,
        })

    def test_only_persistent_failures_exceed_the_grace_period(self):
        sources = {"old": {"ok": False, "error": "HTTP 404"},
                   "new": {"ok": False, "error": "Timeout"},
                   "recovered": {"ok": True, "failing_since": 1}}
        before = copy.deepcopy(sources)
        health = self.health(sources, {"old": {"failing_since": 100}})
        self.assertEqual(health["failed_sources"], 2)
        self.assertEqual(health["stale_failed_sources"], 1)
        self.assertEqual(health["sources"]["old"]["failing_since"], 100)
        self.assertEqual(health["sources"]["new"]["failing_since"], health["last_completed_scan"])
        self.assertNotIn("failing_since", health["sources"]["recovered"])
        self.assertEqual(sources, before)
        self.assertEqual(health_exit_code(health), 1)
        self.assertIn("2 failed (1 down 5h+)", health_summary(health))

    def test_quiet_timer_requires_a_previous_nonempty_scan_and_survives_unknown(self):
        def scan(record, previous, now):
            return self.health({"board": record}, previous, now=now)["sources"]

        unseen = scan({"ok": True, "raw_postings": 0}, {}, 100)
        self.assertNotIn("empty_since", unseen["board"])
        populated = scan({"ok": True, "raw_postings": 4}, unseen, 200)
        self.assertEqual(populated["board"]["empty_since"], 0)
        empty = scan({"ok": True, "raw_postings": 0}, populated, 300)
        self.assertEqual(empty["board"]["empty_since"], 300)
        for record in ({"ok": True}, {"ok": False}, {"ok": False, "skipped": True}):
            empty = scan({**empty["board"], "raw_postings": None, **record}, empty, 400)
            self.assertEqual(empty["board"]["empty_since"], 300)
            self.assertNotIn("raw_scan_at", empty["board"])
        still_empty = scan({"ok": True, "raw_postings": 0}, empty, 500)
        self.assertEqual(still_empty["board"]["empty_since"], 300)
        self.assertEqual(still_empty["board"]["raw_scan_at"], 500)
        recovered = scan({"ok": True, "raw_postings": 1}, still_empty, 600)
        self.assertEqual(recovered["board"]["empty_since"], 0)

    def test_board_and_feeds_record_raw_counts_before_filters(self):
        board = watcher.board_url("lever", "shieldai")
        feed = watcher.SIMPLIFY_URL
        with patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(watcher.requests, "get", side_effect=[
                 Mock(status_code=200, headers={}, json=lambda: [{"id": "a"}]),
                 Mock(status_code=200, headers={}, json=lambda: [{"id": "b", "active": False}]),
             ]):
            watcher.fetch_lever("shieldai")
            self.assertEqual(watcher.fetch_simplify({}), [])
            self.assertEqual(watcher.SOURCE_HEALTH[board].get("raw_postings"), 1)
            self.assertEqual(watcher.SOURCE_HEALTH[feed].get("raw_postings"), 1)

    def test_jobright_page_without_rows_is_a_failure(self):
        repo = "https://raw.githubusercontent.com/jobright-ai/example/master/README.md"
        for text in ("| Company | Title | Location | Date |", "<html>Error</html>", ""):
            with self.subTest(text=text), patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
                 patch.object(watcher.requests, "get", return_value=Mock(status_code=200, headers={}, text=text)):
                watcher.fetch_jobright({"jobright": {"repos": ["example"]}})
                self.assertFalse(watcher.SOURCE_HEALTH[repo]["ok"])

    def test_empty_pages_count_as_empty_even_when_the_total_is_positive(self):
        with patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(watcher.requests, "post", return_value=Mock(
                 status_code=200, headers={}, json=lambda: {"total": 80, "jobPostings": []})), \
             patch.object(watcher.requests, "get", return_value=Mock(
                 status_code=200, headers={}, json=lambda: {"totalFound": 80, "content": []})):
            watcher.fetch_workday("example/External/wd1")
            watcher.fetch_smartrecruiters("Example")
            counts = {url: (r["ok"], r.get("raw_postings")) for url, r in watcher.SOURCE_HEALTH.items()}
        self.assertEqual(list(counts.values()), [(True, 0), (True, 0)], counts)

    def test_workday_counts_raw_search_results_and_preserves_laptop_observation_time(self):
        board = "example/External/wd1"
        url = watcher.board_url("workday", board)
        company = {"name": "Example", "ats": "workday", "tenant": "example", "site": "External", "host": "wd1"}
        snapshot = {"fetched_at": "2026-12-22T12:00:00Z", "boards": {
            board: {"ok": True, "jobs": [], "truncated": True, "total": 0},
        }}
        with patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(watcher.requests, "post", return_value=Mock(
                 status_code=200, headers={}, json=lambda: {"total": 1, "jobPostings": [{}]})):
            self.assertEqual(watcher.fetch_workday(board), [])
            self.assertEqual(watcher.SOURCE_HEALTH[url].get("raw_postings"), 1)
        with patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(watcher, "WORKDAY_RESULTS_LOADER", return_value=snapshot):
            watcher.discover({"companies": [company], "simplify": {"enabled": False}})
            record = watcher.SOURCE_HEALTH[url]
            self.assertEqual(record.get("raw_postings"), 0)
            self.assertEqual(record.get("raw_scan_at"), watcher.parse_fetched_at(snapshot["fetched_at"]).timestamp())

    def test_laptop_collector_hands_off_empty_raw_count(self):
        board = "example/External/wd1"
        cfg = {"companies": [{"name": "Example", "ats": "workday", "tenant": "example",
                              "site": "External", "host": "wd1"}]}
        with patch.object(watcher.requests, "post", return_value=Mock(
                 status_code=200, headers={}, json=lambda: {"total": 0, "jobPostings": []})):
            snapshot = workday_fetch.collect(cfg, dry_run=True)
        self.assertEqual(snapshot["boards"][board].get("total"), 0)
        workday_results.validate_results(snapshot, [board])

    def test_short_outage_succeeds_but_pending_delivery_or_sync_error_fails(self):
        sources = {"new": {"ok": False, "error": "HTTP 503"}}
        self.assertEqual(health_exit_code(self.health(sources)), 0)
        self.assertEqual(health_exit_code(self.health({}, pending_deliveries=1)), 1)
        self.assertEqual(health_exit_code(self.health({}, sync_error="Timeout")), 1)

    def test_issue_number_carries_over_while_down_and_broad_outage_fails(self):
        health = self.health({"down": {"ok": False}, "back": {"ok": True}},
                             {"down": {"failing_since": 1, "issue": 7}, "back": {"issue": 8}})
        self.assertEqual(health["sources"]["down"]["issue"], 7)
        self.assertNotIn("issue", health["sources"]["back"])
        # Fetchers copy the previous record, so a recovered source can arrive with its old issue.
        recovered = self.health({"back": {"ok": True, "issue": 8, "failing_since": 1}})
        self.assertNotIn("issue", recovered["sources"]["back"])

    def test_more_than_max_stale_sources_fails_even_below_the_fraction(self):
        count = MAX_STALE_SOURCES + 1
        sources = {f"s{i}": {"ok": i >= count} for i in range(100)}
        health = self.health(sources, {f"s{i}": {"failing_since": 1} for i in range(count)})
        self.assertEqual(health_exit_code(health), 1)

    def test_one_stale_source_warns_but_a_broad_outage_fails(self):
        def stale(count, total):
            sources = {f"s{i}": {"ok": i >= count} for i in range(total)}
            previous = {f"s{i}": {"failing_since": 1} for i in range(count)}
            return self.health(sources, previous)
        one_of_twenty = stale(1, 20)
        self.assertEqual(one_of_twenty["stale_failed_sources"], 1)
        self.assertEqual(health_exit_code(one_of_twenty), 0)
        self.assertIn("1 failed (1 down 5h+)", health_summary(one_of_twenty))
        self.assertEqual(health_exit_code(stale(2, 20)), 1)
        self.assertEqual(health_exit_code(stale(1, 3)), 1)

    def test_unpolled_sources_do_not_remain_stale(self):
        health = self.health({}, {"removed": {"ok": False, "failing_since": 1}})
        self.assertEqual(health["sources"], {})
        self.assertEqual(health_exit_code(health), 0)

    def test_prolonged_laptop_results_staleness_is_visible_but_nonfatal(self):
        now = LAPTOP_RESULTS_ALERT_AFTER + 100
        health = build_health(
            {"workday:laptop-results": {
                "ok": False, "skipped": True,
                "laptop_unavailable_since": 100,
                "alert_only": True,
                "error": "Laptop Workday results unavailable",
            }},
            {}, now=now, matching_jobs=0, new_jobs=0,
            pending_deliveries=0, sync_error=None,
        )
        self.assertEqual(health["failed_sources"], 1)
        self.assertEqual(health["stale_failed_sources"], 1)
        self.assertEqual(health_exit_code(health), 0)
        self.assertIn("workday:laptop-results", health_summary(health))

    def test_recent_laptop_results_staleness_remains_a_quiet_skip(self):
        health = build_health(
            {"workday:laptop-results": {
                "ok": False, "skipped": True,
                "laptop_unavailable_since": 100,
                "alert_only": True,
                "error": "Laptop Workday results unavailable",
            }},
            {}, now=100 + LAPTOP_RESULTS_ALERT_AFTER - 1,
            matching_jobs=0, new_jobs=0, pending_deliveries=0,
            sync_error=None,
        )
        self.assertEqual(health["failed_sources"], 0)
        self.assertEqual(health["skipped_sources"], 1)
        self.assertEqual(health["stale_failed_sources"], 0)
        self.assertEqual(health_exit_code(health), 0)
