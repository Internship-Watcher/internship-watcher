from datetime import datetime, timezone
import json
import unittest
from contextlib import ExitStack, contextmanager
from unittest.mock import MagicMock, Mock, patch

import db
import pipeline
import watcher
from project_config import validate_config
from publish_shortlinks import VanshShortlinks

NOW = datetime(2026, 12, 31, tzinfo=timezone.utc).timestamp()
SIMPLIFY = "https://raw.githubusercontent.com/SimplifyJobs/New-Grad-Positions/dev/.github/scripts/listings.json"
VANSH = "https://raw.githubusercontent.com/vanshb03/New-Grad-2027/dev/.github/scripts/listings.json"
CFG = {"companies": [], "simplify": {"enabled": False}, "usajobs": {"enabled": False},
       "new_grad": {"enabled": True, "max_age_days": 14}}


def listing(id_, **overrides):
    return {"id": id_, "title": "Software Engineer", "company_name": "Acme",
            "locations": ["Seattle, WA"], "url": f"https://example.test/{id_}", "active": True,
            "category": "Software", "date_posted": NOW, **overrides}


class NewGradDiscoveryTests(unittest.TestCase):
    def scan(self, cfg, responses, previous=None):
        def fetch(url, **kwargs):
            data = responses[url]
            return Mock(status_code=503 if data is None else 200, headers={}, json=Mock(return_value=data))

        with patch.object(watcher, "SOURCE_HEALTH", dict(previous or {})), \
             patch.object(watcher.time, "time", return_value=NOW), \
             patch.object(watcher.time, "sleep"), \
             patch.object(watcher.requests, "get", side_effect=fetch) as get:
            jobs = watcher.discover(cfg)
            return jobs, dict(watcher.SOURCE_HEALTH), [call.args[0] for call in get.call_args_list]

    @contextmanager
    def run_pipeline(self, cfg, jobs, *, previous=None, known_ids=frozenset()):
        with ExitStack() as stack:
            for module, name, result in (
                (watcher, "discover", jobs), (pipeline.state_db, "load_health", previous or {}),
                (pipeline.state_db, "save_health", None), (pipeline, "publish_monitor_health", True),
                (pipeline, "stage_candidates", None), (db, "connect", MagicMock()),
                (db, "sync_default_top_companies", None), (db, "close_missing_feed_jobs", None),
                (db, "close_missing_jobs", None), (db, "refresh_feed_snapshot", None),
                (db, "load_unresolved_vansh_jobs", []), (db, "read_data_summary", {"open_jobs": len(jobs)}),
                (db, "load_known_job_ids", known_ids), (db, "upsert_jobs", set()),
            ):
                stack.enter_context(patch.object(module, name, return_value=result))
            stack.enter_context(patch.object(type(pipeline.CONFIG_PATH), "read_text", return_value=json.dumps(cfg)))
            stack.enter_context(patch.object(watcher, "SOURCE_HEALTH", {}))
            self.assertEqual(pipeline.main(), 0)
            yield

    def test_config_is_off_by_default_and_validates_options(self):
        self.assertEqual(json.loads(pipeline.CONFIG_PATH.read_text())["new_grad"],
                         {"enabled": False, "max_age_days": 14})
        for bad in ([], {"enabled": 1}, {"max_age_days": True}, {"max_age_days": -1}):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "new_grad"):
                validate_config({**CFG, "new_grad": bad})

    def test_off_matches_absent_config_with_no_requests_rows_health_or_closure(self):
        baseline = {k: v for k, v in CFG.items() if k != "new_grad"}
        previous = {SIMPLIFY: {"ok": False}, VANSH: {"ok": True}}
        off, health, requests = self.scan({**baseline, "new_grad": {"enabled": False}}, {}, previous)
        absent, absent_health, absent_requests = self.scan(baseline, {}, previous)
        self.assertEqual((off, off.boards, off.feed_present_ids, off.aged_feed_jobs, health, requests),
                         (absent, absent.boards, absent.feed_present_ids, absent.aged_feed_jobs,
                          absent_health, absent_requests))
        self.assertEqual((health, requests, off.feed_present_ids), (previous, [], {}))

    def test_age_boundary_unknown_dates_and_known_older_rows(self):
        rows = [listing("edge", date_posted=NOW - 14 * 86400),
                listing("old", date_posted=NOW - 14 * 86400 - 1),
                listing("unknown", date_posted=None)]
        jobs, _, _ = self.scan(CFG, {SIMPLIFY: rows, VANSH: []})
        self.assertEqual([(j["id"], j["kind"]) for j in jobs], [("simplify_new_grad:edge", "new_grad")])
        self.assertEqual({j["id"] for j in jobs.aged_feed_jobs},
                         {"simplify_new_grad:old", "simplify_new_grad:unknown"})
        self.assertEqual(jobs.feed_present_ids["simplify_new_grad"],
                         {"simplify_new_grad:edge", "simplify_new_grad:old", "simplify_new_grad:unknown"})
        with self.run_pipeline(CFG, jobs, known_ids=frozenset({"simplify_new_grad:old"})):
            self.assertEqual({j["id"] for j in db.upsert_jobs.call_args.args[0]},
                             {"simplify_new_grad:edge", "simplify_new_grad:old"})

    def test_disabled_pipeline_preserves_previous_grad_health_without_publishing_it(self):
        previous = {SIMPLIFY: {"ok": False, "failing_since": NOW - 86400, "raw_snapshot_size": 100}}
        cfg = {**CFG, "new_grad": {"enabled": False}}
        jobs, _, _ = self.scan(cfg, {}, previous)
        with self.run_pipeline(cfg, jobs, previous={"sources": previous}):
            self.assertEqual(pipeline.state_db.save_health.call_args.args[0]["sources"], previous)
            self.assertEqual(pipeline.publish_monitor_health.call_args.args[0]["sources"], {})
            self.assertEqual(db.close_missing_feed_jobs.call_args.args[0], {})
            self.assertEqual(db.close_missing_jobs.call_args.args[0], set())
            self.assertEqual(db.upsert_jobs.call_args.args[0], [])
            db.load_known_job_ids.assert_not_called()
            db.load_unresolved_vansh_jobs.assert_not_called()

    def test_title_location_category_and_degree_exclusions(self):
        for title in ("Intern", "Internship", "Co-op", "Cooperative Education", "Senior", "Sr.",
                      "Staff", "Principal", "Lead", "Manager", "PhD", "Ph.D.", "MBA", "M.B.A."):
            with self.subTest(title=title):
                jobs, _, _ = self.scan(CFG, {SIMPLIFY: [listing("good"), listing("bad", title=f"Software Engineer {title}")],
                                             VANSH: [listing("bad", title=f"Software Engineer {title}")]})
                self.assertEqual([j["id"] for j in jobs], ["simplify_new_grad:good"])
        rows = [listing("bachelors", degrees=["Bachelor's", "Master's"]),
                listing("unlisted", degrees=[]), listing("missing"),
                listing("masters", degrees=["Master's"]), listing("other", category="Other"),
                listing("location", locations=["London"]), listing("title", title="Unpaid Software Engineer"),
                listing("regex", title="Marketing Coordinator")]
        cfg = {**CFG, "exclude_keywords": ["unpaid"], "exclude_locations": ["London"],
               "title_exclude": ["Marketing"]}
        jobs, _, _ = self.scan(cfg, {SIMPLIFY: rows, VANSH: []})
        self.assertEqual({j["id"] for j in jobs},
                         {f"simplify_new_grad:{id_}" for id_ in ("bachelors", "unlisted", "missing")})

    def test_titles_above_entry_level_are_left_out(self):
        above = ("Software Engineer 2", "Software Engineer II", "Engineer 2 – Systems", "Electrical Engineer Level 2",
                 "Printed Circuit Board Designer 3", "Process Engineer 4 - Technology", "Data Scientist, III",
                 "Associate Director – Digital/Data", "Mid-Level Software Engineer", "Product Manager",
                 "Senior Associate Product Manager", "Associate Product Marketing Manager")
        entry = ("Software Engineer 1", "Software Engineer I", "Software Engineer 1/2 - Radar", "Data Scientist 1, 2, Or 3",
                 "Software Engineer I/II", "Software Engineer - Team 2", "New Grad 2027: Software Engineer", "Web3 Engineer",
                 "Software Engineer, 24/7 Operations", "Engineer, Class of 2027",
                 "Associate Product Manager", "Associate Technical Product Manager", "Product Manager, New Grad")
        jobs, _, _ = self.scan(CFG, {SIMPLIFY: [listing(title, title=title) for title in (*above, *entry)], VANSH: []})
        self.assertEqual({j["title"] for j in jobs}, set(entry))

    def test_board_markers_use_only_supported_boards_and_existing_responses(self):
        companies = [{"name": ats, "ats": ats, "board": "acme"}
                     for ats in ("greenhouse", "lever", "ashby", "smartrecruiters", "oracle")]
        companies.append({"name": "workday", "ats": "workday", "board": "acme/Careers/wd5"})
        original_url = watcher.board_url

        def url(ats):
            return watcher.board_url(ats, "acme")

        stamp = datetime.fromtimestamp(NOW, timezone.utc).isoformat()
        titles = ["New Grad", "New Graduate", "University Grad", "Recent Graduate", "College Grad",
                  "Early Career", "Early Talent", "Entry-Level", "Class of 2027"]
        gh = [{"id": i, "title": f"Software Engineer - {title}", "first_published": stamp,
               "absolute_url": f"https://example.test/gh/{i}"} for i, title in enumerate(titles, 1)]
        gh += [{"id": 20, "title": "Entry Level Software Intern", "first_published": stamp},
               {"id": 21, "title": "Software Engineer", "first_published": stamp},
               {"id": 22, "title": "New Grad Engineer", "updated_at": stamp}]
        with patch.dict(watcher.ATS_FETCHERS, {
            ats: Mock(return_value=[{"id": f"{ats}:acme:24", "title": "New Grad SWE", "posted_at": stamp}])
            for ats in ("smartrecruiters", "oracle")
        }), patch.object(watcher, "company_board", side_effect=lambda c: c["board"]), \
             patch.object(watcher, "board_url", side_effect=lambda ats, board:
                          f"https://example.test/{ats}" if ats == "oracle" else original_url(ats, board)), \
             patch.object(watcher, "WORKDAY_RESULTS_LOADER", return_value={
                 "fetched_at": stamp, "boards": {"acme/Careers/wd5": {"ok": True, "total": 1, "jobs": [
                     {"id": "workday:acme/Careers/wd5:27", "title": "New Grad Engineer", "posted_at": stamp},
                 ]}},
             }):
            jobs, _, requests = self.scan({**CFG, "companies": companies}, {
                url("greenhouse"): {"jobs": gh},
                url("lever"): [{"id": "24", "text": "Entry Level Engineer", "createdAt": int(NOW * 1000)}],
                url("ashby"): {"jobs": [{"id": "25", "title": "Early Career Engineer", "publishedAt": stamp}]},
                SIMPLIFY: [], VANSH: [],
            })
        grad = [j for j in jobs if j.get("kind") == "new_grad"]
        self.assertEqual({j["source"] for j in grad}, {"greenhouse", "lever", "ashby"})
        self.assertEqual(len(grad), len(titles) + 2)
        self.assertEqual([j["id"] for j in jobs if j.get("kind") != "new_grad"], ["greenhouse:acme:20"])
        self.assertEqual({j["id"] for j in jobs.aged_feed_jobs}, {"new_grad:greenhouse:acme:22"})
        self.assertEqual(len(requests), 5)
        self.assertIn("new_grad:greenhouse:acme", jobs.boards)

    def test_failed_or_short_feeds_supply_no_closure_snapshot(self):
        jobs, health, _ = self.scan(CFG, {SIMPLIFY: None, VANSH: [listing("a", active=False)]},
                                    {VANSH: {"raw_snapshot_size": 100}})
        self.assertEqual(jobs.feed_present_ids, {})
        self.assertFalse(health[SIMPLIFY]["ok"])
        self.assertFalse(health[VANSH]["ok"])


class NewGradShortlinkTests(unittest.TestCase):
    def test_shared_cache_resolves_both_vansh_sources(self):
        jobs = [{"id": f"{source}:123", "url": "https://go.vansh.nyc/abc"}
                for source in ("vanshb03", "vanshb03_new_grad")]
        with patch("state_db.load_shortlink_parts", return_value={
            "links": {"abc": {"url": "https://example.test/job"}}
        }) as load:
            VanshShortlinks(include_new_grad=True).apply_cached(jobs)
        self.assertEqual([j["url"] for j in jobs], ["https://example.test/job"] * 2)
        self.assertEqual(load.call_args.args[0], {"abc"})
