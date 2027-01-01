"""Listings the scraper used to drop, merge or keep open by mistake."""
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from job_utils import job_identity
import pipeline
import watcher

CFG = json.loads((Path(__file__).resolve().parents[1] / "config.json").read_text())


def matches(title="Software Engineer Intern", location="Seattle, WA"):
    return watcher.listing_matches({"title": title, "location": location}, CFG)


class FilterTests(unittest.TestCase):
    def test_a_job_open_in_the_us_and_elsewhere_is_kept(self):
        for place in ("US and Canada", "Remote - US / Canada", "U.S. / Canada", "Remote (US, Canada)", "Toronto or U.S. remote"):
            with self.subTest(place):
                self.assertTrue(matches(location=place))
        for place in ("Remote, Canada", "Toronto, ON", "Dublin", "Join us in London"):
            with self.subTest(place):
                self.assertFalse(matches(location=place))

    def test_co_op_is_read_however_it_is_written(self):
        for title in ("Software Developer Co-op", "Software Developer Co op", "Software Developer Co\u2011op",
                      "Software Developer Co\u2010op", "Software Developer Co\u2013op", "Software Developer Coop"):
            with self.subTest(title):
                self.assertTrue(matches(title))
        self.assertFalse(matches("Software Developer, Co operations"))

    def test_sde_and_sdet_are_software_roles(self):
        roles = watcher.board_roles(CFG)
        assert roles
        for title in ("sde intern", "sdet intern", "swe intern"):
            self.assertTrue(roles.search(title), title)

    def test_a_new_simplify_category_is_read_wherever_it_appears(self):
        def row(job_id, category):
            return {"id": job_id, "active": True, "is_visible": True, "company_name": "Small Co", "category": category,
                    "title": "Software Engineer Intern", "locations": ["Austin, TX"], "terms": ["Summer 2027"],
                    "url": f"https://example.test/{job_id}", "date_posted": 4_000_000_000}
        rows = [row("known", "Software"), row("new", "Brand New Name")]
        for order in (rows, rows[::-1]):
            with patch.object(watcher, "_read_json_feed", return_value=(order, {"simplify:known", "simplify:new"}, set())):
                self.assertEqual({j["id"] for j in watcher.fetch_simplify(CFG)}, {"simplify:known", "simplify:new"})


class IdentityTests(unittest.TestCase):
    BASE = "https://acme.wd1.myworkdayjobs.com/en-US/careers/job/Boston/"

    def identity(self, path):
        return job_identity({"id": "simplify:1", "url": self.BASE + path})

    def test_a_workday_apply_link_is_its_own_job(self):
        job = self.identity("Software-Intern_R1")
        for step in ("/apply", "/apply/", "/apply/applyManually", "/apply/autofillWithResume", "/apply/useMyLastApplication"):
            with self.subTest(step):
                self.assertEqual(self.identity("Software-Intern_R1" + step), job)
        self.assertNotEqual(self.identity("Hardware-Intern_R2/apply"), job)

    def test_a_job_titled_apply_keeps_its_own_identity(self):
        self.assertEqual(job_identity({"id": "x", "url": "https://acme.wd1.myworkdayjobs.com/careers/job/apply"}),
                         "workday:acme:apply")


class BoardPresenceTests(unittest.TestCase):
    def test_a_posting_changed_to_something_we_do_not_list_counts_as_gone(self):
        def row(name, title="Software Engineer Intern - Summer 2027", location="Seattle, WA"):
            return {"id": "greenhouse:acme:" + name, "title": title, "location": location}
        rows = [row("same"), row("moved", location="Toronto, ON"), row("old-term", title="Software Engineer Intern - Summer 2026"),
                row("full-time", title="Software Engineer"), row("no-place", location=""), row("no-title", title="")]
        self.assertEqual(pipeline.listed_board_ids({"greenhouse:acme": rows}, CFG),
                         {"greenhouse:acme:same", "greenhouse:acme:no-place", "greenhouse:acme:no-title"})


if __name__ == "__main__":
    unittest.main()
