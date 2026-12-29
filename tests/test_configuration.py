import json
import unittest

from project_config import default_top_names, validate_config


class TopRoutingTests(unittest.TestCase):
    def test_top_false_wins_over_company_keywords(self):
        with open("config.json") as f:
            cfg = json.load(f)
        names = {n.lower() for n in default_top_names(cfg)}
        for leaked in ("rockwell automation", "motorola", "sierra nevada corporation"):
            self.assertNotIn(leaked, names)
        # coverage unchanged: keyword still configured, and unrelated keywords stay top
        keywords = {k.lower() for k in cfg["simplify"]["company_keywords"]}
        self.assertIn("rockwell automation", keywords)
        self.assertTrue({"kla", "google", "garmin"} <= names)

class ConfigurationTests(unittest.TestCase):
    def test_smartrecruiters_requires_a_board_string(self):
        company = {"name": "Example", "ats": "smartrecruiters"}
        validate_config({"companies": [{**company, "board": "Example", "top": False}]})
        for board in (None, 1, "", "  "):
            with self.subTest(board=board), self.assertRaisesRegex(ValueError, "board string"):
                validate_config({"companies": [{**company, "board": board}]})

    def test_workday_board_facets_cannot_be_combined_with_searches(self):
        company = {"name": "Example", "ats": "workday", "tenant": "example",
                   "site": "Careers", "host": "wd5",
                   "workday_facets": {"type": ["intern"]},
                   "workday_searches": [{"search_text": "intern"}]}
        with self.assertRaisesRegex(ValueError, "workday_searches"):
            validate_config({"companies": [company]})

    def test_workday_search_count_limit(self):
        company = {"name": "Example", "ats": "workday", "tenant": "example",
                   "site": "Careers", "host": "wd5"}
        search = {"search_text": "intern"}
        validate_config({"companies": [{**company, "workday_searches": [search] * 5}]})
        with self.assertRaisesRegex(ValueError, "workday_searches"):
            validate_config({"companies": [{**company, "workday_searches": [search] * 6}]})

    def test_workday_facets_and_page_limit(self):
        company = {"name": "Example", "ats": "workday", "tenant": "example",
                   "site": "Careers", "host": "wd5"}
        validate_config({"companies": [{
            **company, "max_pages": 20,
            "workday_facets": {"workerSubType": ["intern", "student"], "timeType": ["part"]},
        }]})
        for facets in (None, [], {}, {str(i): ["intern"] for i in range(6)},
                       {1: ["intern"]}, {"": ["intern"]}, {"  ": ["intern"]},
                       {"type": "intern"}, {"type": []}, {"type": [1]},
                       {"type": [""]}, {"type": ["  "]}):
            with self.subTest(facets=facets), self.assertRaisesRegex(ValueError, "workday_facets"):
                validate_config({"companies": [{**company, "workday_facets": facets}]})
        for max_pages in (0, 21, True, "20"):
            with self.subTest(max_pages=max_pages), self.assertRaisesRegex(ValueError, "max_pages"):
                validate_config({"companies": [{**company, "max_pages": max_pages}]})

    def test_scattered_internship_boards_search_the_intern_type_and_the_default(self):
        # RTX and HP spread internships across the whole "intern" search, so the page cap
        # misses most of them. The type facet alone lost 2 of 77 RTX roles in a full scan.
        with open("config.json") as f:
            companies = {c["name"]: c for c in json.load(f)["companies"] if c["ats"] == "workday"}
        for name, facet in (("RTX", "bac5186f63f2103219f0c765df903245"),
                            ("HP Inc.", "98cbd30d374e1033353f1fbd0c2452f5")):
            with self.subTest(name=name):
                self.assertEqual(companies[name]["workday_searches"], [
                    {"search_text": "intern", "facets": {"workerSubType": [facet]}}, {"search_text": "intern"}])
                self.assertEqual(companies[name]["max_pages"], 20)
        self.assertEqual(companies["Walmart"]["max_pages"], 5)

    def test_workday_search_configuration(self):
        company = {"name": "Example", "ats": "workday", "tenant": "example",
                   "site": "Careers", "host": "wd5"}
        validate_config({"companies": [{**company, "workday_searches": [
            {"search_text": "internship"}, {"search_text": "intern", "facets": {"type": ["intern"]}},
        ]}]})
        for searches in (None, [], ["intern"], [{}], [{"search_text": 1}],
                         [{"search_text": " "}], [{"search_text": "intern", "extra": True}],
                         [{"search_text": "intern", "facets": {"type": []}}]):
            with self.subTest(searches=searches), self.assertRaisesRegex(ValueError, "workday_searches"):
                validate_config({"companies": [{**company, "workday_searches": searches}]})

    def test_bad_feed_options_fail_before_a_scan(self):
        invalid = [
            ({"simplify": []}, "simplify must be an object"),
            ({"simplify": {"company_keywords": "Postman"}}, "simplify.company_keywords"),
            ({"simplify": {"max_age_days": True}}, "simplify.max_age_days"),
            ({"jobright": {"repos": "internships"}}, "jobright.repos"),
            ({"jobright": {"enabled": "false"}}, "jobright.enabled"),
            ({"jobright": {"missing_grace_days": 0}}, "jobright.missing_grace_days"),
            ({"jobright": {"missing_grace_days": True}}, "jobright.missing_grace_days"),
            ({"keep_unknown_terms": "false"}, "keep_unknown_terms"),
        ]
        for options, message in invalid:
            with self.subTest(options=options), self.assertRaisesRegex(ValueError, message):
                validate_config({"companies": [], **options})

class JobrightGraceDefaultTests(unittest.TestCase):
    def test_default_missing_grace_is_thirty_days(self):
        import project_config
        self.assertEqual(project_config.DEFAULT_JOBRIGHT_MISSING_GRACE_DAYS, 30)
