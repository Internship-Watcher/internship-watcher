import json
from pathlib import Path
import unittest
from datetime import datetime, timezone
import time
from unittest.mock import Mock, patch

import watcher
from jobright_fixture import jobright_readme, jobright_rows


class CompanyKeywordTests(unittest.TestCase):
    def test_company_matching_handles_keyword_case(self):
        self.assertTrue(watcher.company_matches("Chroma", ["Chroma"]))
        self.assertTrue(watcher.company_matches("Acme Labs", ["Acme"]))

    def test_cursor_and_chroma_use_one_specific_default_each(self):
        cfg = json.loads((Path(__file__).resolve().parents[1] / "config.json").read_text())
        keywords = cfg["simplify"]["company_keywords"]
        relevant = [k for k in keywords if k.lower() in {"cursor", "cursor (anysphere)", "anysphere", "chroma"}]
        self.assertEqual(relevant, ["Anysphere", "Chroma"])
        keys = [k.lower() for k in keywords]
        self.assertTrue(watcher.company_matches("Cursor (Anysphere)", keys))
        self.assertTrue(watcher.company_matches("Chroma", keys))
        self.assertFalse(watcher.company_matches("Cursor Technologies", keys))


class FeedSuccessTests(unittest.TestCase):

    def test_failed_or_skipped_feed_is_not_successful(self):
        cfg = {"simplify": {"enabled": True, "url": "feed"}}
        for record in ({"ok": False, "error": "timeout"}, {"ok": True, "skipped": True}):
            with self.subTest(record=record):
                watcher.SOURCE_HEALTH.clear()
                def fetch(_cfg):
                    watcher.SOURCE_HEALTH["feed"] = record.copy()
                    return []
                with patch.object(watcher, "fetch_simplify", side_effect=fetch):
                    self.assertNotIn("simplify", watcher.discover(cfg).feeds)

    def test_partial_jobright_failure_keeps_its_jobs_but_is_not_successful(self):
        cfg = {"simplify": {"enabled": False}, "jobright": {"enabled": True, "repos": ["one", "two"]}}
        readme = jobright_readme(jobright_rows(20))
        def fetch(url):
            watcher.SOURCE_HEALTH[url] = {"ok": url.endswith("/one/master/README.md")}
            return readme if watcher.SOURCE_HEALTH[url]["ok"] else None
        watcher.SOURCE_HEALTH.clear()
        with patch.object(watcher, "get_text", side_effect=fetch):
            jobs = watcher.discover(cfg)
        self.assertEqual(len(jobs), 20)
        self.assertNotIn("jobright", jobs.feeds)
        self.assertNotIn("jobright", jobs.feed_present_ids)


class FeedFetcherTests(unittest.TestCase):
    def test_ats_fetchers_map_native_fields_and_ids(self):
        greenhouse = {
            "jobs": [{"id": 17, "title": "Summer SWE Intern",
                       "location": {"name": "Dublin, OH"},
                       "absolute_url": "https://boards.greenhouse.io/acme/jobs/17"}]
        }
        lever = [{"id": "l-2", "text": "Backend Intern",
                  "categories": {"location": "Austin, TX"},
                  "hostedUrl": "https://jobs.lever.co/acme/l-2"}]
        ashby = {"jobs": [{"id": "a-3", "title": "Data Intern",
                            "location": "New York, NY", "jobUrl": "https://jobs.ashbyhq.com/acme/a-3"}]}
        with patch.object(watcher, "get", side_effect=[greenhouse, lever, ashby]):
            self.assertEqual(watcher.fetch_greenhouse("acme"), [{
                "id": "greenhouse:acme:17", "title": "Summer SWE Intern",
                "location": "Dublin, OH",
                "url": "https://boards.greenhouse.io/acme/jobs/17"}])
            self.assertEqual(watcher.fetch_lever("acme"), [{
                "id": "lever:acme:l-2", "title": "Backend Intern",
                "location": "Austin, TX", "url": "https://jobs.lever.co/acme/l-2"}])
            self.assertEqual(watcher.fetch_ashby("acme"), [{
                "id": "ashby:acme:a-3", "title": "Data Intern",
                "location": "New York, NY", "url": "https://jobs.ashbyhq.com/acme/a-3"}])

    def test_simplify_filters_visibility_age_and_company_word_boundaries(self):
        now = datetime.now(timezone.utc).timestamp()
        feed = [
            {"id": "keep", "active": True, "is_visible": True,
             "date_posted": now, "company_name": "Acme",
             "title": "Summer SWE Intern", "locations": ["Austin, TX"], "url": "u"},
            {"id": "substring", "active": True, "is_visible": True,
             "date_posted": now, "company_name": "Acme Labs",
             "title": "Summer SWE Intern", "locations": ["Austin, TX"], "url": "u2"},
            {"id": "hidden", "active": True, "is_visible": False,
             "date_posted": now, "company_name": "Acme", "title": "Intern", "locations": [], "url": "u3"},
            {"id": "old", "active": True, "is_visible": True,
             "date_posted": now - 15 * 86400, "company_name": "Acme", "title": "Intern", "locations": [], "url": "u4"},
        ]
        cfg = {"simplify": {"url": "feed", "company_keywords": ["Acme"], "max_age_days": 7}}
        with patch.object(watcher, "get", return_value=feed):
            jobs = watcher.fetch_simplify(cfg)
        self.assertEqual([j["id"] for j in jobs], ["simplify:keep", "simplify:substring"])
        self.assertEqual(jobs[0]["location"], "Austin, TX")

    def test_jobright_inherits_company_and_ignores_malformed_date(self):
        today = datetime.now(timezone.utc).strftime("%b %d")
        text = jobright_readme([
            "| **[Acme](https://acme.example)** | **[Summer SWE Intern](https://jobright.ai/jobs/info/abc123)** | Dublin, OH | x | " + today + " |",
            "| ↳ | **[Backend Intern](https://jobright.ai/jobs/info/def456)** | Austin, TX | x | " + today + " |",
            "| **[Acme](https://acme.example)** | **[Bad Date Intern](https://jobright.ai/jobs/info/deadbeef)** | Austin, TX | x | Foo 99 |",
        ])
        cfg = {"jobright": {"repos": ["synthetic"], "max_age_days": 2}}
        with patch.object(watcher, "get_text", return_value=text):
            jobs = watcher.fetch_jobright(cfg)
        self.assertEqual([j["id"] for j in jobs], ["jobright:abc123", "jobright:def456"])
        self.assertEqual([j["company"] for j in jobs], ["Acme", "Acme"])
        self.assertEqual(jobs[1]["url"], "https://jobright.ai/jobs/info/def456")


class FilteringAndRoutingTests(unittest.TestCase):
    def test_discover_applies_same_title_term_and_location_filters_to_every_source(self):
        good = lambda source: {"id": source + ":good", "title": "Summer SWE Intern",
                               "location": "Dublin, OH", "url": "https://example.test/" + source}
        bad_title = lambda source: {"id": source + ":bad-title", "title": "Summer Marketing Intern",
                                    "location": "Austin, TX", "url": "https://example.test/" + source + "-m"}
        bad_term = lambda source: {"id": source + ":bad-term", "title": "Summer 2026 SWE Intern",
                                   "location": "Austin, TX", "url": "https://example.test/" + source + "-t"}
        bad_location = lambda source: {"id": source + ":bad-location", "title": "Summer SWE Intern",
                                       "location": "Dublin, Ireland", "url": "https://example.test/" + source + "-l"}
        cfg = {
            "companies": [{"name": "GH", "ats": "greenhouse", "board": "gh"},
                          {"name": "Lever", "ats": "lever", "board": "lever"},
                          {"name": "Ashby", "ats": "ashby", "board": "ashby"}],
            "include_keywords": ["intern"], "exclude_keywords": ["marketing"],
            "exclude_locations": ["dublin", "ireland"], "terms": ["Summer 2027"],
            "simplify": {"enabled": True}, "jobright": {"enabled": True},
        }
        sources = ["greenhouse", "lever", "ashby", "simplify", "jobright"]
        def feed(name):
            return [good(name), bad_title(name), bad_term(name), bad_location(name)]
        with patch.object(watcher, "ATS_FETCHERS", {name: (lambda org, n=name: feed(n))
                                                       for name in ("greenhouse", "lever", "ashby")}), \
             patch.object(watcher, "fetch_simplify", side_effect=lambda c: feed("simplify")), \
             patch.object(watcher, "fetch_jobright", side_effect=lambda c: feed("jobright")):
            found = watcher.discover(cfg)
        self.assertEqual({j["id"] for j in found}, {name + ":good" for name in sources})

    def test_location_exclusion_keeps_us_city_with_same_name(self):
        self.assertFalse(watcher.location_excluded("Dublin, OH", ["dublin", "ireland"]))
        self.assertTrue(watcher.location_excluded("Dublin, Ireland", ["dublin", "ireland"]))

class Vanshb03Tests(unittest.TestCase):
    def listing(self, jid, **overrides):
        return {"id": jid, "active": True, "is_visible": True, "date_posted": time.time(),
                "company_name": "Rockwell", "title": "Firmware Intern", "season": "Summer",
                "locations": ["Austin, TX", "Dallas, TX", "Plano, TX", "Frisco, TX"],
                "url": f"https://go.vansh.nyc/{jid}", **overrides}

    def fetch(self, data, **feed):
        cfg = {"vanshb03": {"enabled": True, **feed}}
        with patch.object(watcher, "source_items", return_value=data):
            return watcher.fetch_vanshb03(cfg)

    def test_maps_fields_and_labels_seasons_like_simplify(self):
        job, = self.fetch([self.listing("a")])
        self.assertEqual(job["id"], "vanshb03:a")
        self.assertEqual(job["terms"], ["Summer 2027"])
        self.assertEqual(job["location"], "Austin, TX, Dallas, TX, Plano, TX")
        self.assertEqual(job["url"], "https://go.vansh.nyc/a")

    def test_fall_belongs_to_the_previous_year_and_slashes_split(self):
        self.assertEqual(watcher.vanshb03_terms("Fall", 2027), ["Fall 2026"])
        self.assertEqual(watcher.vanshb03_terms("Spring/Summer", 2027), ["Spring 2027", "Summer 2027"])
        self.assertEqual(watcher.vanshb03_terms(None, 2027), [])

    def test_inactive_hidden_and_old_listings_are_skipped(self):
        data = [self.listing("ok"), self.listing("off", active=False),
                self.listing("hid", is_visible=False),
                self.listing("old", date_posted=time.time() - 30 * 86400),
                self.listing("undated", date_posted=None)]
        self.assertEqual([j["id"] for j in self.fetch(data)], ["vanshb03:ok", "vanshb03:undated"])
        old = self.fetch(data, max_age_days=60)
        self.assertIn("vanshb03:old", [j["id"] for j in old])

class CategoryTests(unittest.TestCase):
    def listing(self, jid, company, category):
        return {"id": jid, "active": True, "date_posted": time.time(), "company_name": company,
                "title": "Firmware Intern", "locations": ["Austin, TX"], "url": f"https://x.example/{jid}",
                "terms": ["Summer 2027"], "category": category}

    def fetch(self, **simplify):
        data = [self.listing("1", "Google", "Software"), self.listing("2", "Rockwell", "Hardware"),
                self.listing("3", "Rockwell", "Software"), self.listing("4", "Jump", "Quant")]
        cfg = {"simplify": {"enabled": True, "company_keywords": ["google"], **simplify}}
        with patch.object(watcher, "source_items", return_value=data):
            return {j["id"]: j for j in watcher.fetch_simplify(cfg)}

    def test_categories_are_pulled_regardless_of_company(self):
        self.assertEqual(set(self.fetch()), {"simplify:1"})
        found = self.fetch(include_categories=["hardware", "Quant"])
        self.assertEqual(set(found), {"simplify:1", "simplify:2", "simplify:4"})
        self.assertEqual(found["simplify:2"]["category"], "Hardware")

    def test_category_roles_filter_only_category_pulls(self):
        data = [self.listing("1", "Google", "Hardware"), self.listing("2", "Rockwell", "Hardware"),
                self.listing("3", "Rockwell", "Hardware"), self.listing("4", "Jump", "Quant")]
        data[0]["title"] = "Mechanical Test Intern"      # tracked company: category roles do not apply
        data[1]["title"] = "FPGA Design Intern"
        data[2]["title"] = "Optical Engineer Intern"
        cfg = {"simplify": {"enabled": True, "company_keywords": ["google"],
                            "include_categories": ["Hardware", "Quant"],
                            "category_roles": {"Hardware": ["fpga", "embedded", "firmware"]}}}
        with patch.object(watcher, "source_items", return_value=data):
            ids = {j["id"] for j in watcher.fetch_simplify(cfg)}
        self.assertEqual(ids, {"simplify:1", "simplify:2", "simplify:4"})

    def test_category_exclude_drops_unwanted_category_pulls_only(self):
        data = [self.listing("1", "Google", "Hardware"), self.listing("2", "Rockwell", "Hardware"),
                self.listing("3", "Rockwell", "Hardware"), self.listing("4", "Rockwell", "Quant")]
        data[0]["title"] = "Materials Intern"            # tracked company: not filtered
        data[1]["title"] = "Optical Engineer Intern"     # fits a computer engineer: kept
        data[2]["title"] = "Materials Process Engineer Intern"
        data[3]["title"] = "Materials Quant Intern"      # exclusion is per category
        cfg = {"simplify": {"enabled": True, "company_keywords": ["google"],
                            "include_categories": ["Hardware", "Quant"],
                            "category_exclude": {"Hardware": ["materials", "process engineer"]}}}
        with patch.object(watcher, "source_items", return_value=data):
            ids = {j["id"] for j in watcher.fetch_simplify(cfg)}
        self.assertEqual(ids, {"simplify:1", "simplify:2", "simplify:4"})

    def test_non_top_boards_keep_only_configured_roles(self):
        cfg = {"companies": [{"name": "Broad Co", "ats": "greenhouse", "board": "b", "top": False},
                             {"name": "Star Co", "ats": "greenhouse", "board": "s"}],
               "include_keywords": ["intern"], "terms": [], "simplify": {"enabled": False},
               "alert_channels": [{"name": "swe", "webhook_env": "DISCORD_WEBHOOK_SWE", "roles": ["software"]}]}
        jobs = lambda board: [{"id": f"greenhouse:{board}:1", "title": "Software Intern", "location": "", "url": "https://e.test/1" + board},
                              {"id": f"greenhouse:{board}:2", "title": "Ticketing Intern", "location": "", "url": "https://e.test/2" + board}]
        with patch.object(watcher, "ATS_FETCHERS", {"greenhouse": jobs}):
            found = watcher.discover(cfg)
        self.assertEqual({j["id"] for j in found},
                         {"greenhouse:b:1", "greenhouse:s:1", "greenhouse:s:2"})

    def test_shipped_non_top_board_roles_keep_specific_technical_titles(self):
        cfg = json.loads((Path(__file__).resolve().parents[1] / "config.json").read_text())
        cfg["companies"] = [{"name": "Broad Co", "ats": "greenhouse", "board": "b", "top": False}]
        for feed in ("simplify", "vanshb03", "hackedrico", "jobright", "new_grad"):
            cfg[feed]["enabled"] = False
        wanted = [
            "Engineering Intern, SRE",
            "iOS Engineer Intern",
            "Radar Digital Signal Processing (DSP) Intern/Co-Op",
            "DSP Intern",
            "Android Intern",
            "Developer Intern",
            "Forward Deployed Engineer Intern",
            "Forward-Deployed Engineer Intern",
            "Gameplay Intern",
            "Displays Intern",
            "Simulation Intern",
            "Solutions Architect Intern",
        ]
        excluded = [
            "Manufacturing Engineering Intern",
            "Social Studio Co-op",
            "Technology Sales Intern",
            "Product Intern",
        ]
        jobs = [{"id": f"greenhouse:b:{i}", "title": title, "location": "Austin, TX",
                 "url": f"https://e.test/jobs/{i}"} for i, title in enumerate(wanted + excluded)]
        with patch.object(watcher, "ATS_FETCHERS", {"greenhouse": Mock(return_value=jobs)}):
            found = watcher.discover(cfg)
        self.assertEqual({job["title"] for job in found}, set(wanted))

    def test_company_top_flag_is_validated(self):
        from project_config import validate_config
        with self.assertRaises(ValueError):
            validate_config({"companies": [{"name": "X", "ats": "greenhouse", "board": "x", "top": "no"}]})

    def test_category_lists_are_validated(self):
        from project_config import validate_config
        validate_config({"companies": [], "simplify": {"include_categories": ["Hardware"]}})
        with self.assertRaises(ValueError):
            validate_config({"companies": [], "simplify": {"include_categories": "Hardware"}})
        validate_config({"companies": [], "simplify": {"category_roles": {"Hardware": ["fpga"]}}})
        for option in ("category_roles", "category_exclude"):
            for bad in ({"Hardware": "fpga"}, ["fpga"], {"Hardware": [1]}):
                with self.assertRaises(ValueError):
                    validate_config({"companies": [], "simplify": {option: bad}})


class AlertChannelTests(unittest.TestCase):
    CFG = {"companies": [], "alert_channels": [
        {"name": "quant", "webhook_env": "DISCORD_WEBHOOK_QUANT", "companies": ["Jane Street", "Citadel"]},
        {"name": "ml-nyc", "webhook_env": "DISCORD_WEBHOOK_MLNYC", "roles": ["machine learning", "ml"],
         "locations": ["New York"], "terms": ["Summer 2027"]}]}

    def test_alert_channels_are_validated(self):
        from project_config import validate_config
        validate_config(self.CFG)
        for bad in ("quant", [{"webhook_env": "DISCORD_WEBHOOK_X"}],
                    [{"name": "x", "webhook_env": "SECRET"}],
                    [{"name": "x", "webhook_env": "DISCORD_WEBHOOK_X", "roles": "ml"}]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate_config({"companies": [], "alert_channels": bad})

    def test_a_channel_with_no_filter_is_rejected(self):
        from project_config import validate_config
        with self.assertRaises(ValueError):
            validate_config({"companies": [], "alert_channels": [
                {"name": "all", "webhook_env": "DISCORD_WEBHOOK_ALL", "companies": []}]})
        with self.assertRaises(ValueError):
            validate_config({"companies": [], "alert_channels": [
                {"name": "x", "webhook_env": "DISCORD_WEBHOOK_X", "roles": ["a"], "exclude_roles": "b"}]})


class SimplifyCacheTests(unittest.TestCase):
    URL = "https://feed.example/listings.json"
    CFG = {"simplify": {"enabled": True, "url": URL, "max_age_days": 7}, "terms": ["Summer 2027"]}
    LISTING = [{"id": "1", "active": True, "date_posted": time.time(), "company_name": "Acme",
                "title": "SWE Intern", "locations": ["Austin, TX"], "url": "https://x.example/1",
                "terms": ["Summer 2027"]}]

    def setUp(self):
        watcher.SOURCE_HEALTH.clear()
        self.addCleanup(watcher.SOURCE_HEALTH.clear)

    def ok(self, etag="v1"):
        return Mock(status_code=200, headers={"ETag": etag}, json=lambda: self.LISTING)

    def fetch(self, *responses, cfg=None):
        with patch.object(watcher.requests, "get", side_effect=list(responses)) as get:
            jobs = watcher.fetch_simplify(cfg or self.CFG)
        sent = get.call_args.kwargs["headers"].get("If-None-Match") if get.call_args else None
        return jobs, sent

    def test_first_fetch_is_full_and_stores_the_etag(self):
        jobs, sent = self.fetch(self.ok())
        self.assertEqual([j["id"] for j in jobs], ["simplify:1"])
        self.assertIsNone(sent)
        record = watcher.SOURCE_HEALTH[self.URL]
        self.assertEqual(record["etag"], "v1")
        self.assertTrue(record["ok"] and record["filter_digest"] and record["full_fetch"])

    def test_unchanged_feed_returns_nothing_and_keeps_the_cache(self):
        self.fetch(self.ok())
        before = watcher.SOURCE_HEALTH[self.URL]
        jobs, sent = self.fetch(Mock(status_code=304, headers={}))
        self.assertEqual((jobs, sent), ([], "v1"))
        after = watcher.SOURCE_HEALTH[self.URL]
        self.assertIsNot(after, before)  # counts as polled this run
        self.assertTrue(after["ok"])
        self.assertEqual((after["etag"], after["full_fetch"]), (before["etag"], before["full_fetch"]))

    def test_changed_feed_replaces_the_etag(self):
        self.fetch(self.ok("v1"))
        jobs, sent = self.fetch(self.ok("v2"))
        self.assertEqual((len(jobs), sent), (1, "v1"))
        self.assertEqual(watcher.SOURCE_HEALTH[self.URL]["etag"], "v2")

    def test_filter_change_or_age_forces_a_full_fetch(self):
        self.fetch(self.ok())
        changed = {**self.CFG, "terms": ["Fall 2027"]}
        self.assertIsNone(self.fetch(self.ok(), cfg=changed)[1])
        watcher.SOURCE_HEALTH[self.URL]["full_fetch"] = time.time() - watcher.FULL_FETCH_INTERVAL - 1
        self.assertIsNone(self.fetch(self.ok(), cfg=changed)[1])

    def test_failed_source_never_uses_the_cache(self):
        self.fetch(self.ok())
        with patch.object(watcher.time, "sleep"):
            self.fetch(*[Mock(status_code=500, headers={})] * 3)
            self.assertFalse(watcher.SOURCE_HEALTH[self.URL]["ok"])
            self.assertIsNone(self.fetch(self.ok())[1])


if __name__ == "__main__":
    unittest.main()


class DefaultTopCompaniesTests(unittest.TestCase):
    def test_non_top_boards_are_not_default_top_companies(self):
        import db
        conn = Mock()
        conn.__enter__ = Mock(return_value=conn)
        conn.__exit__ = Mock(return_value=False)
        cfg = {"companies": [{"name": "Star", "ats": "greenhouse", "board": "s"},
                             {"name": "Broad", "ats": "greenhouse", "board": "b", "top": False}],
               "simplify": {"company_keywords": ["google"]}}
        with patch.object(db, "connect", return_value=conn):
            db.sync_default_top_companies(cfg)
        rows = conn.cursor.return_value.executemany.call_args[0][1]
        self.assertEqual(rows, [("Star",), ("google",)])
