"""USAJOBS discovery from trimmed search records. Every request is mocked."""
import json
import os
import re
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

import requests

import usajobs_feed
import watcher
from job_utils import job_terms
from project_config import validate_config

URL = "https://data.usajobs.gov/api/search"
FIXTURE = Path(__file__).parent / "fixtures" / "usajobs.json"
CFG = {"companies": [], "simplify": {"enabled": False}, "terms": ["Summer 2027"],
       "include_keywords": ["intern", "internship", "co-op"],
       "alert_channels": [{"roles": ["software", "information technology"]}]}
CREDS = {"USAJOBS_API_KEY": "mock-api-key", "USAJOBS_EMAIL": "mock@example.test"}
NOW = datetime(2026, 12, 31, 18, tzinfo=timezone.utc).timestamp()


def response(items, *, count=None, total=None, status=200):
    return Mock(status_code=status, json=Mock(return_value={"SearchResult": {
        "SearchResultItems": items,
        "SearchResultCount": len(items) if count is None else count,
        "SearchResultCountAll": len(items) if total is None else total,
    }}))


class USAJobsTests(unittest.TestCase):
    def setUp(self):
        self.rows = json.loads(FIXTURE.read_text())
        self.now = self.enterContext(patch.object(watcher.time, "time", return_value=NOW))
        self.enterContext(patch.dict(os.environ, CREDS, clear=True))
        self.enterContext(patch.dict(watcher.SOURCE_HEALTH, {}, clear=True))
        self.get = self.enterContext(patch.object(requests, "get", side_effect=self.search))

    def search(self, url, *, params, headers, timeout, allow_redirects):
        self.assertEqual(url, URL)
        self.assertEqual(headers, {"Host": "data.usajobs.gov", "User-Agent": CREDS["USAJOBS_EMAIL"],
                                   "Authorization-Key": CREDS["USAJOBS_API_KEY"]})
        self.assertEqual(timeout, 20)
        self.assertFalse(allow_redirects)
        self.assertEqual(params["Page"], 1)
        if params["PositionTitle"] == "intern":
            return response(self.rows[3:5])
        # "intern" doesn't find "internship". Few titles say it, so an empty answer is normal.
        if params["PositionTitle"] == "internship":
            return response(self.rows[2:3])
        self.assertEqual(params["PositionTitle"], "student trainee")
        return response(self.rows[:2] + self.rows[5:])

    def test_filters_and_formats_real_rows(self):
        found = watcher.discover(CFG)
        self.assertEqual(len(self.get.call_args_list), 3)
        jobs = {job["id"]: job for job in found}
        self.assertEqual(set(jobs), {"usajobs:" + row["MatchedObjectId"]
                                     for row in self.rows[:3] + self.rows[5:]})
        job = jobs["usajobs:897953400"]
        self.assertEqual(job["title"], "Information Technology Intern (Student Trainee)")
        self.assertEqual(job["url"], "https://www.usajobs.gov/job/897953400")
        raw = self.rows[0]["MatchedObjectDescriptor"]
        self.assertEqual((job["company"], job["location"], job["feed"]),
                         (raw["OrganizationName"], raw["PositionLocationDisplay"], "usajobs"))
        self.assertEqual(datetime.fromtimestamp(job["date_posted"], timezone.utc).date().isoformat(),
                         raw["PublicationStartDate"][:10])
        self.assertEqual(job_terms(job), [])
        self.assertEqual(jobs["usajobs:891497900"]["title"], self.rows[2]["MatchedObjectDescriptor"]["PositionTitle"])
        self.assertEqual(jobs["usajobs:897153900"]["title"], "Engineering and Architecture Intern (Student Trainee)")
        self.assertEqual(found.feed_present_ids["usajobs"],
                         {"usajobs:" + row["MatchedObjectId"] for row in self.rows})

    def test_whole_words_role_match_and_title_season(self):
        for row, title in zip(self.rows, ("Software Co-op (Summer 2027)", "Software Internal",
                                          "Software Intern (Fall 2027)", "Software Internship (High School)",
                                          "Software Intern (Summer 2027)", "Student Trainee (General)")):
            row["MatchedObjectDescriptor"]["PositionTitle"] = title
        self.rows[-1]["MatchedObjectDescriptor"]["JobCategory"] = [{"Code": "1599"}]
        found = watcher.discover(CFG)
        self.assertEqual({job["title"] for job in found},
                         {"Software Co-op (Summer 2027)", "Software Intern (Summer 2027)", "General Intern (Student Trainee)"})

    def test_office_automation_is_clerical_work(self):
        def title(text):
            return usajobs_feed.Posting("usajobs:1", text, "Agency", "", 0, 0, frozenset()).internship_title(re.compile("automation"))
        self.assertIsNone(title("Student Trainee (Clerk/Office Automation)"))
        self.assertEqual(title("Test Automation Intern"), "Test Automation Intern")

    def test_only_a_complete_read_can_close_expired_ids(self):
        expired = self.rows[0]["MatchedObjectDescriptor"]
        expired["ApplicationCloseDate"] = "2026-12-31T13:59:59.9970"
        self.assertFalse(watcher.discover(CFG).feed_inactive_ids["usajobs"])
        self.now.return_value += 3600
        found = watcher.discover(CFG)
        self.assertEqual(found.feed_inactive_ids["usajobs"], {"usajobs:897953400"})
        self.assertNotIn("usajobs:897953400", found.feed_present_ids["usajobs"])
        self.assertNotIn("usajobs:897953400", {job["id"] for job in found})

    def test_missing_credentials_and_disabled_source_are_quiet(self):
        for env, enabled in (({"USAJOBS_API_KEY": ""}, True), ({"USAJOBS_EMAIL": ""}, True), ({}, False)):
            with self.subTest(env=env, enabled=enabled), patch.dict(os.environ, env):
                found = watcher.discover({**CFG, "usajobs": {"enabled": enabled}})
                self.assertNotIn("usajobs", found.feed_present_ids)
                self.assertNotIn(URL, watcher.SOURCE_HEALTH)
        self.get.assert_not_called()

    def test_hourly_skip_keeps_health_and_cannot_close(self):
        watcher.discover(CFG)
        self.now.return_value += 3599
        found = watcher.discover(CFG)
        self.assertEqual(len(self.get.call_args_list), 3)
        self.assertEqual(found.feed_present_ids, {})
        self.assertEqual(found.feed_inactive_ids, {})
        self.assertIn(URL, found.unchanged_sources)
        self.assertEqual(watcher.SOURCE_HEALTH[URL]["last_attempt"], NOW)
        self.now.return_value += 1
        watcher.discover(CFG)
        self.assertEqual(len(self.get.call_args_list), 6)

    def test_pagination_uses_distinct_ids_and_combines_overlapping_searches(self):
        rows = [{**self.rows[0], "MatchedObjectId": str(i)} for i in range(1, 502)]
        def paginated(_url, *, params, **_kwargs):
            if params["PositionTitle"] == "student trainee":
                return response(rows[-1:])
            if params["PositionTitle"] == "internship":
                return response([])
            self.assertEqual(params["ResultsPerPage"], 500)
            return response(rows[:500] if params["Page"] == 1 else rows[500:], total=501)
        self.get.side_effect = paginated
        found = watcher.discover(CFG)
        self.assertEqual(len(self.get.call_args_list), 4)
        self.assertEqual(len(found), 501)
        self.assertEqual(len(found.feed_present_ids["usajobs"]), 501)

    def test_bad_reads_cannot_close_and_errors_do_not_expose_credentials(self):
        expired = self.rows[0]["MatchedObjectDescriptor"]
        expired["ApplicationCloseDate"] = "2026-12-30T23:59:59.9970"
        for bad in (response([]), response(self.rows[:1], count=2), response(self.rows[:1], total=2),
                    response([self.rows[0], self.rows[0]]), response([{"MatchedObjectId": "1"}]),
                    response([{}], total=501),
                    response([], status=429), response([], status=302),
                    requests.ConnectionError(" ".join(CREDS.values()))):
            with self.subTest(bad=type(bad).__name__):
                watcher.SOURCE_HEALTH.clear()
                self.get.side_effect = lambda url, **kw: (
                    self.search(url, **kw) if kw["params"]["PositionTitle"] != "intern"
                    else bad if isinstance(bad, Mock) else Mock(json=Mock(side_effect=bad), status_code=200))
                found = watcher.discover(CFG)
                self.assertEqual(found.feed_present_ids, {})
                self.assertEqual(found.feed_inactive_ids, {})
                health = watcher.SOURCE_HEALTH[URL]
                self.assertFalse(health["ok"])
                self.assertTrue(health["alert_only"])
                self.assertEqual(health["last_attempt"], NOW)
                for secret in CREDS.values():
                    self.assertNotIn(secret, repr(health))

    def test_page_limit_and_inconsistent_later_pages_cannot_close(self):
        rows = [{**self.rows[0], "MatchedObjectId": str(i)} for i in range(1, 1001)]
        for next_total, count in ((1001, 500), (900, 400), (1001, 499)):
            def paginated(_url, *, params, **_kwargs):
                if params["PositionTitle"] == "student trainee":
                    return response(self.rows)
                if params["PositionTitle"] == "internship":
                    return response([])
                if params["Page"] == 1:
                    return response(rows[:500], total=1001)
                return response(rows[500:500 + count], total=next_total)
            with self.subTest(next_total=next_total, count=count):
                watcher.SOURCE_HEALTH.clear()
                self.get.reset_mock(side_effect=True)
                self.get.side_effect = paginated
                result = watcher.discover(CFG)
                self.assertEqual(len(self.get.call_args_list), 4)
                self.assertEqual(result.feed_present_ids, {})
                self.assertEqual(result.feed_inactive_ids, {})
                self.assertFalse(watcher.SOURCE_HEALTH[URL]["ok"])

    def test_shipped_config_and_booleans(self):
        cfg = json.loads((FIXTURE.parents[2] / "config.json").read_text())
        self.assertEqual(cfg["usajobs"], {"enabled": True})
        with self.assertRaisesRegex(ValueError, "usajobs.enabled"):
            validate_config({"companies": [], "usajobs": {"enabled": "yes"}})
