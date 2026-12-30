from datetime import date, timedelta
import unittest
from unittest.mock import MagicMock

import pipeline
import watcher
from job_utils import term_matches
from project_config import validate_config

# Shared with the database tests. Titles use the existing adjacent-year rule.
SEASON_CASES = (
    ("Winter 2027 Intern", [], True),
    ("2027 / Spring Intern", [], True),
    ("Spring Intern 2027", [], False),
    ("Spring/Summer 2027 Intern", [], False),
    ("Spring 2027 Intern", ["Autumn 2027", "N/A"], False),
    ("2027 Intern", [], False),
    ("Intern", ["N/A", "TBD", "Unknown"], False),
    ("Intern", ["SPRING 2027", "N/A"], True),
    ("_Winter 2027 Intern", [], False),
    ("Spring 2027 Intern", ["Custom"], True),
    ("Intern", ["Fall 2026"], True),
)


class SeasonTests(unittest.TestCase):
    def test_start_dates(self):
        for season, month, day in (("Winter", 1, 1), ("Spring", 1, 15),
                                   ("Summer", 6, 1), ("Fall", 9, 1)):
            start = date(2027, month, day)
            term = f"{season} 2027"
            for title in (f"Intern – {term}", "Intern 2027"):
                with self.subTest(season=season, title=title):
                    self.assertTrue(term_matches({"title": title}, [term], today=start - timedelta(days=1)))
                    self.assertFalse(term_matches({"title": title}, [term], today=start))

    def test_past_seasons_without_a_configured_filter(self):
        for title, terms, expired in SEASON_CASES:
            with self.subTest(title=title, terms=terms):
                self.assertEqual(term_matches({"title": title, "terms": terms}, [], today=date(2027, 1, 15)),
                                 not expired)

    def test_mixed_seasons_and_unknowns(self):
        today = date(2027, 1, 15)
        job = {"title": "Spring 2027 Intern", "terms": ["Autumn 2027", "N/A"]}
        self.assertTrue(watcher.listing_matches(job, {"terms": ["Fall 2027"]}, today=today))
        self.assertFalse(watcher.listing_matches(job, {"terms": ["Spring 2027"]}, today=today))
        self.assertTrue(term_matches({"title": "Intern", "terms": ["Unknown"]}, ["Winter 2027"], today=today))

    def test_laptop_live_checks_use_run_day(self):
        conn = MagicMock()
        conn.execute.return_value.fetchall.return_value = [
            ("jobright:a", "Winter 2027 Intern", "", []),
            ("jobright:b", "Spring 2027 Intern", "", []),
        ]
        self.assertEqual(pipeline.eligible_live_jobs(conn, {"jobright:a", "jobright:b"}, {},
                                                     today=date(2027, 1, 1)), {"jobright:b"})

    def test_laptop_hash_changes_only_at_rollover(self):
        cfg = {"companies": []}
        dec = pipeline.laptop_config_hash(cfg, date(2026, 12, 31))
        winter = pipeline.laptop_config_hash(cfg, date(2027, 1, 1))
        self.assertNotEqual(dec, winter)
        self.assertEqual(winter, pipeline.laptop_config_hash(cfg, date(2027, 1, 14)))
        self.assertNotEqual(winter, pipeline.laptop_config_hash(cfg, date(2027, 1, 15)))

    def test_job_cleanup_switch_requires_boolean(self):
        validate_config({"companies": []})
        validate_config({"companies": [], "delete_old_jobs": True})
        for value in ("false", 1, None):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "delete_old_jobs"):
                validate_config({"companies": [], "delete_old_jobs": value})
