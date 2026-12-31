"""The HackedRico/2027-cyber-jobs list, read from a made-up fixture."""
import json
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

import db
import watcher
from job_utils import job_identity
from project_config import validate_config

FIXTURE = Path(__file__).parent / "fixtures" / "hackedrico.json"
FEED = "https://feed.test/listings.json"
GOOD = "hackedrico:https://jobs.acme.test/1?id=7"
OLD = "hackedrico:https://jobs.acme.test/old"
CLOSED = "hackedrico:https://bolt.test/closed"
MARKETING = "hackedrico:https://echo.test/marketing"
CFG = {"companies": [], "simplify": {"enabled": False},
       "hackedrico": {"enabled": True, "max_age_days": 14, "url": FEED},
       "include_keywords": ["intern"], "exclude_keywords": ["marketing"], "terms": ["Summer 2027"]}


def rows():
    today = datetime.now(timezone.utc).date()
    text = FIXTURE.read_text().replace("RECENT", str(today - timedelta(days=1)))
    return json.loads(text.replace("OLD", str(today - timedelta(days=30))))


def response(data):
    def parse():
        return json.loads(data) if isinstance(data, str) else data
    return Mock(status_code=200, headers={}, json=parse)


class HackedRicoTests(unittest.TestCase):
    def setUp(self):
        health = patch.dict(watcher.SOURCE_HEALTH, {}, clear=True)
        health.start()
        self.addCleanup(health.stop)

    def discover(self, data, cfg=CFG, boards=None):
        boards = boards or []
        def get(url, **kwargs):
            return response(data if url == FEED else {"jobs": boards})
        with patch.object(watcher.requests, "get", side_effect=get), patch.object(watcher.time, "sleep"):
            return watcher.discover(cfg)

    def test_reads_only_open_recent_interns_with_a_web_link(self):
        found = self.discover(rows())
        self.assertEqual([j["id"] for j in found], [GOOD])
        job = found[0]
        self.assertEqual((job["company"], job["title"], job["location"], job["feed"]),
                         ("Acme", "Cyber Security Intern - Summer 2027", "Austin, TX", "hackedrico"))
        self.assertEqual(job["url"], "https://jobs.acme.test/1?utm_source=list&id=7")
        self.assertEqual(job["terms"], [])
        self.assertEqual([j["id"] for j in found.aged_feed_jobs], [OLD])

    def test_season_in_the_title_is_filtered_like_other_lists(self):
        data = rows()
        data[0]["role"] = "Cyber Security Intern - Summer 2026"
        self.assertEqual(list(self.discover(data)), [])

    def test_closed_and_missing_rows(self):
        found = self.discover(rows())
        self.assertEqual(found.feed_present_ids["hackedrico"], {GOOD, OLD, MARKETING})
        self.assertEqual(found.feed_inactive_ids["hackedrico"], {CLOSED})

    def test_ids_are_stable_between_runs(self):
        data = rows()
        first = self.discover(data)[0]["id"]
        data[0]["url"] = "https://JOBS.acme.test/1?id=7&utm_source=other"
        data.reverse()
        self.assertEqual([j["id"] for j in self.discover(data)], [first])

    def test_a_repeated_link_is_one_job_and_open_wins(self):
        data = rows()
        data += [data[0], {**data[0], "closed": True}]
        found = self.discover(data)
        self.assertEqual([j["id"] for j in found], [GOOD])
        self.assertNotIn(GOOD, found.feed_inactive_ids["hackedrico"])

    def test_a_very_long_link_still_gets_a_usable_stable_id(self):
        data = rows()[:1]
        data[0]["url"] = "https://jobs.acme.test/" + "a" * 600
        first, second = self.discover(data)[0]["id"], self.discover(data)[0]["id"]
        self.assertEqual(first, second)
        self.assertTrue(first.startswith("hackedrico:"))
        self.assertLessEqual(len(first), 512)

    def test_a_board_copy_has_the_same_identity(self):
        link = "https://job-boards.greenhouse.io/acme/jobs/12"
        data = rows()[:1]
        data[0]["url"] = link + "?utm_source=list"
        cfg = {**CFG, "companies": [{"name": "Acme", "ats": "greenhouse", "board": "acme"}]}
        board = [{"id": 12, "title": "Security Intern", "location": {"name": "Austin, TX"}, "absolute_url": link}]
        found = self.discover(data, cfg, board)
        self.assertEqual([j["feed"] for j in found], ["boards", "hackedrico"])
        self.assertEqual(job_identity(found[0]), job_identity(found[1]))

    def test_a_renamed_field_is_a_source_problem(self):
        for field in ("company", "role", "location", "type", "url", "date_added"):
            with self.subTest(field=field):
                watcher.SOURCE_HEALTH.clear()
                data = rows()
                data[1]["renamed"] = data[1].pop(field)
                found = self.discover(data)
                self.assertEqual(watcher.SOURCE_HEALTH[FEED]["error"], "Malformed feed listing")
                self.assertFalse(watcher.SOURCE_HEALTH[FEED]["ok"])
                self.assertNotIn("hackedrico", found.feed_present_ids)

    def test_bad_values_are_a_source_problem(self):
        for field, value in (("closed", "yes"), ("date_added", "soon"), ("url", None), ("url", "https://[bad")):
            with self.subTest(field=field, value=value):
                watcher.SOURCE_HEALTH.clear()
                data = rows()
                data[0][field] = value
                self.assertNotIn("hackedrico", self.discover(data).feed_present_ids)
                self.assertFalse(watcher.SOURCE_HEALTH[FEED]["ok"])

    def test_malformed_and_empty_files_are_source_problems(self):
        for data in ("not json", "", {"jobs": []}, ["row"]):
            with self.subTest(data=data):
                watcher.SOURCE_HEALTH.clear()
                found = self.discover(data)
                self.assertEqual(list(found), [])
                self.assertFalse(watcher.SOURCE_HEALTH[FEED]["ok"])
                self.assertNotIn("hackedrico", found.feed_present_ids)

    def test_an_empty_list_closes_nothing_and_is_watched(self):
        for data in ([], [rows()[6]]):
            with self.subTest(data=data):
                watcher.SOURCE_HEALTH.clear()
                found = self.discover(data)
                record = watcher.SOURCE_HEALTH[FEED]
                self.assertEqual((record["raw_postings"], record["empty_grace_hours"]), (0, 5))
                conn = MagicMock()
                db.close_missing_feed_jobs(found.feed_present_ids, time.time(), found.feed_inactive_ids, conn=conn)
                conn.execute.assert_not_called()

    def test_closure_uses_the_shared_safeguards(self):
        conn = MagicMock()
        conn.execute.return_value.fetchone.return_value = (True,)
        db.close_missing_feed_jobs({"hackedrico": {GOOD}}, datetime.now(timezone.utc), conn=conn)
        params = conn.execute.call_args_list[-1].args[1]
        self.assertEqual((params["source"], params["min_retained"], params["grace"]),
                         ("hackedrico", db.MIN_FEED_RETAINED_FRACTION, db.MISSING_GRACE_SECONDS))

    def test_shipped_config_and_options(self):
        cfg = json.loads((Path(__file__).resolve().parents[1] / "config.json").read_text())
        self.assertEqual(cfg["hackedrico"], {"enabled": True, "max_age_days": 14})
        with self.assertRaisesRegex(ValueError, "hackedrico.max_age_days"):
            validate_config({"companies": [], "hackedrico": {"max_age_days": True}})


if __name__ == "__main__":
    unittest.main()
