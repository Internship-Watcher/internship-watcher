import json
import unittest
from pathlib import Path

import watcher

CFG = json.loads(Path("config.json").read_text())


class FilterTests(unittest.TestCase):
    def test_foreign_cities_without_a_country_are_dropped(self):
        for place in ("Abu Dhabi", "Sao Paulo", "São Paulo", "Baku", "Toulouse", "Petah-Tikva", "Petah Tikva", "Burnaby",
                      "Markham", "Auckland, NZ", "Querétaro", "Queretaro", "SuZhou", "Kanagawa", "Mexicali"):
            with self.subTest(place=place):
                self.assertTrue(watcher.location_excluded(place, CFG["exclude_locations"]))
        for place in ("Markham, IL", "Auckland, CA", "Los Angeles", "2 Locations", "Aguadilla, Puerto Rico", ""):
            with self.subTest(place=place):
                self.assertFalse(watcher.location_excluded(place, CFG["exclude_locations"]))

    def test_role_words_do_not_let_in_sales_or_display_design(self):
        def kept(title):
            return watcher.listing_matches({"title": title, "location": "Austin, TX", "terms": []}, CFG)
        for title in ("Business Developer Intern", "Visual Displays Intern", "Visual Display Intern"):
            with self.subTest(title=title):
                self.assertFalse(kept(title))
        for title in ("Software Developer Intern", "Business Intelligence Developer Intern", "Displays Engineer Intern",
                      "Software Engineer Intern, Visual Display"):
            with self.subTest(title=title):
                self.assertTrue(kept(title))


if __name__ == "__main__":
    unittest.main()
