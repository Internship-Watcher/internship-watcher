import json
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import watcher

CFG = json.loads(Path("config.json").read_text())
TITLES = json.loads(Path("site/src/lib/graduate-titles.json").read_text())


def job(title, **values):
    return {"title": title, "location": "New York, NY", "terms": ["Summer 2027"], **values}


def listing(ident, title="Software Engineer Intern", category="Software", company="Acme", **values):
    return {"id": ident, "active": True, "is_visible": True, "company_name": company, "category": category,
            "title": title, "terms": ["Summer 2027"], "locations": ["New York, NY"],
            "url": f"https://example.com/{ident}", "date_posted": time.time(), **values}


class TitleFilterTests(unittest.TestCase):
    def check(self, titles, wanted):
        for title in titles:
            with self.subTest(title=title):
                self.assertEqual(watcher.listing_matches(job(title), CFG), wanted)

    def test_technical_titles_survive_a_non_technical_word(self):
        self.check(("Site Reliability Engineering Intern, Supply Chain Technology",
                    "Software Engineer Intern, Campus Recruiting", "Human Resources Data & Analytics Intern",
                    "Supply Chain Data, AI and Business Intelligence Co-op Intern",
                    "Hardware Developer Intern - Supply Chain", "Treasury Accounting AI Solution Engineer Intern",
                    "Simulation Engineer Intern - Materials & Surface Chemistry"), True)

    def test_non_technical_titles_still_drop(self):
        self.check(("2027 Supply Chain Intern", "Supply Chain Analyst Internship", "Legal Intern",
                    "Corporate Accounting Analyst Intern", "Finance Intern", "HR Intern", "Recruiting Intern",
                    "Scientist, Chemistry Internship", "Mechanical Engineer Co-op, Atlas Hardware",
                    "Chemical Engineer Intern - Data", "Unpaid Software Intern"), False)

    def test_student_jobs_without_the_word_intern(self):
        self.check(("Student Researcher - Seed Model - LLM", "Contract Student Worker - Software Engineer (40hrs/wk)",
                    "Data Science Summer Analyst", "Summer Associate (Business Intelligence & Data Analytics)"), True)
        self.check(("Real Estate Summer Analyst", "2028 Venture & Growth Summer Analyst", "Research Fellow",
                    "AI Resident", "Software Engineer"), False)

    def test_graduate_only_titles_drop_but_new_grad_jobs_do_not(self):
        for title in TITLES["graduateOnly"]:
            with self.subTest(title=title):
                self.assertTrue(watcher.graduate_only(title))
                self.assertFalse(watcher.listing_matches(job(title), CFG))
        for title in TITLES["open"]:
            with self.subTest(title=title):
                self.assertFalse(watcher.graduate_only(title))
        self.assertTrue(watcher.listing_matches(job("Software Engineer, New Grad (MS)", kind="new_grad"), CFG))

    def test_broad_employers_keep_technical_roles(self):
        roles = watcher.board_roles(CFG)
        assert roles is not None
        for title in ("Summer 2027 Intern-Cloud Engineering", "Systems Administrator - Summer Intern",
                      "Intern, Compiler Engineer", "Bell Labs RFIC Design Intern", "Reinforcement Learning Engineer Intern",
                      "2027 Electronic Components Lab Undergrad Intern", "Power Engineer Intern",
                      "Summer 2027 Intern-Networking and Computer Engineering"):
            with self.subTest(title=title):
                self.assertTrue(roles.search(title.lower()))
        for title in ("Landscape Architecture Intern", "Environmental Health & Safety Engineer Intern", "Social Network Intern"):
            with self.subTest(title=title):
                self.assertFalse(roles.search(title.lower()))


class SimplifyTests(unittest.TestCase):
    def fetch(self, *rows, cfg=None):
        with patch.object(watcher, "source_items", return_value=list(rows)):
            return watcher.fetch_simplify(cfg or CFG)

    def test_renamed_categories_are_read_under_their_usual_name(self):
        found = {j["id"]: j["category"] for j in self.fetch(
            listing("a", category="Software Engineering"), listing("b", category="Data Science, AI & Machine Learning"),
            listing("c", category="Product Management"), listing("d", category="Hardware Engineering"),
            listing("e", category="Quantitative Finance"))}
        self.assertEqual(found, {"simplify:a": "Software", "simplify:b": "AI/ML/Data", "simplify:c": "Product",
                                 "simplify:d": "Hardware", "simplify:e": "Quant"})

    def test_an_unknown_category_keeps_only_titles_with_a_role_word(self):
        found = self.fetch(listing("a", category="Brand New Name"),
                           listing("b", category="Brand New Name", title="Marketing Intern"),
                           listing("c", category="Other"))
        self.assertEqual({j["id"] for j in found}, {"simplify:a"})

    def test_graduate_only_degrees_drop_and_close(self):
        found = self.fetch(listing("phd", degrees=["PhD"]), listing("ms", degrees=["Master's", "PhD"]),
                           listing("both", degrees=["Bachelor's", "Master's"]), listing("aa", degrees=["Associate's"]),
                           listing("none", degrees=[]), listing("missing"),
                           listing("title", title="Software Engineer Intern - PhD"),
                           listing("named", title="Software Engineer Intern (BS/MS)", degrees=["Master's"]))
        kept = {"simplify:both", "simplify:aa", "simplify:none", "simplify:missing", "simplify:named"}
        self.assertEqual({j["id"] for j in found if watcher.listing_matches(j, CFG)}, kept)
        self.assertEqual(found.title_excluded_ids, {"simplify:phd", "simplify:ms", "simplify:title"})


if __name__ == "__main__":
    unittest.main()
