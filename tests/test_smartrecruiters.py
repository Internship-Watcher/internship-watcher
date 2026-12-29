import unittest
from unittest.mock import Mock, patch

import watcher


URL = "https://api.smartrecruiters.com/v1/companies/Example/postings"


def posting(job_id, **location):
    return {"id": str(job_id), "name": "Software Intern", "location": location,
            "company": {"name": "Example"}}


def page(*jobs, total=None, status=200):
    return Mock(status_code=status, json=lambda: {
        "content": list(jobs), "totalFound": len(jobs) if total is None else total,
    })


class SmartRecruitersTests(unittest.TestCase):
    def setUp(self):
        health = patch.dict(watcher.SOURCE_HEALTH, clear=True)
        health.start()
        self.addCleanup(health.stop)

    def test_searches_merge_ids_and_use_public_urls_and_locations(self):
        intern = posting(1, fullLocation="Seattle, WA, US", city="ignored")
        with patch.object(watcher.requests, "get", side_effect=[
            page(intern, posting(2, fullLocation="Denver, CO", remote=True)),
            page(intern, posting(3, city="Boston", region="MA", country="US"),
                 posting(4, fullLocation="Ho Chi Minh, , Vietnam")),
        ]) as get:
            jobs = watcher.fetch_smartrecruiters("Example")
        self.assertEqual(jobs[0], {
            "id": "smartrecruiters:Example:1", "title": "Software Intern",
            "location": "Seattle, WA, US", "url": "https://jobs.smartrecruiters.com/Example/1",
        })
        self.assertEqual([job["location"] for job in jobs], [
            "Seattle, WA, US", "Denver, CO, Remote", "Boston, MA, US", "Ho Chi Minh, Vietnam",
        ])
        self.assertEqual([call.args[0] for call in get.call_args_list], [URL, URL])
        self.assertEqual([call.kwargs["params"] for call in get.call_args_list], [
            {"q": "intern", "limit": 100, "offset": 0},
            {"q": "co-op", "limit": 100, "offset": 0},
        ])
        self.assertTrue(watcher.SOURCE_HEALTH[URL]["ok"])
        self.assertFalse(watcher.SOURCE_HEALTH[URL].get("truncated", False))

    def test_remote_posting_keeps_geography_for_location_exclusions(self):
        cfg = {"companies": [{"ats": "smartrecruiters", "name": "Example", "board": "Example"}],
               "include_keywords": ["intern"], "exclude_locations": ["Canada"],
               "simplify": {"enabled": False}, "vanshb03": {"enabled": False},
               "jobright": {"enabled": False}}
        with patch.object(watcher.requests, "get", side_effect=[
                page(posting(1, fullLocation="Toronto, Canada", remote=True),
                     posting(2, city="Toronto", country="Canada"),
                     posting(3, remote=True)), page()]):
            jobs = watcher.discover(cfg)
        self.assertEqual([job["id"] for job in jobs], ["smartrecruiters:Example:3"])
        self.assertEqual(jobs.boards["smartrecruiters:Example"][0]["location"], "Toronto, Canada, Remote")

    def test_pagination_stops_at_total_even_on_a_full_page(self):
        with patch.object(watcher.requests, "get", side_effect=[
            page(*(posting(i) for i in range(100)), total=200),
            page(*(posting(i) for i in range(100, 200)), total=200), page(),
        ]) as get:
            self.assertEqual(len(watcher.fetch_smartrecruiters("Example")), 200)
        self.assertEqual([call.kwargs["params"]["offset"] for call in get.call_args_list], [0, 100, 0])
        self.assertFalse(watcher.SOURCE_HEALTH[URL].get("truncated", False))

    def test_changing_totals_within_a_search_mark_the_board_truncated(self):
        for first_total, last_total, remaining in ((200, 0, 0), (101, 102, 2)):
            with self.subTest(first_total=first_total, last_total=last_total), patch.object(
                watcher.requests, "get", side_effect=[
                    page(*(posting(i) for i in range(100)), total=first_total),
                    page(*(posting(i) for i in range(100, 100 + remaining)), total=last_total),
                    page(posting(201)),
                ],
            ):
                jobs = watcher.fetch_smartrecruiters("Example")
                self.assertEqual(len(jobs), 101 + remaining)
                self.assertTrue(watcher.SOURCE_HEALTH[URL]["ok"])
                self.assertTrue(watcher.SOURCE_HEALTH[URL].get("truncated", False))

    def test_cap_marks_board_truncated_and_a_complete_scan_clears_it(self):
        def get_page(url, *, params, **kwargs):
            if params["q"] == "co-op":
                return page(posting(1001))
            offset = params["offset"]
            return page(*(posting(i) for i in range(offset, min(offset + 100, 1001))), total=1001)

        with patch.object(watcher.requests, "get", side_effect=get_page) as get:
            self.assertEqual(len(watcher.fetch_smartrecruiters("Example")), 1001)
        self.assertEqual([call.kwargs["params"]["offset"] for call in get.call_args_list],
                         [*range(0, 1000, 100), 0])
        self.assertTrue(watcher.SOURCE_HEALTH[URL]["truncated"])
        with patch.object(watcher.requests, "get", side_effect=[page(), page(posting(1))]):
            self.assertEqual(len(watcher.fetch_smartrecruiters("Example")), 1)
        self.assertFalse(watcher.SOURCE_HEALTH[URL].get("truncated", False))

    def test_two_empty_searches_mark_board_healthy_but_truncated(self):
        with patch.object(watcher.requests, "get", return_value=page()) as get:
            self.assertEqual(watcher.fetch_smartrecruiters("Example"), [])
        self.assertEqual(get.call_count, 2)
        self.assertTrue(watcher.SOURCE_HEALTH[URL]["ok"])
        self.assertTrue(watcher.SOURCE_HEALTH[URL].get("truncated", False))

    def test_failed_search_cannot_report_a_healthy_partial_board(self):
        with patch.object(watcher.requests, "get", side_effect=[page(posting(1)), page(status=503)]):
            self.assertEqual(watcher.fetch_smartrecruiters("Example"), [])
        self.assertFalse(watcher.SOURCE_HEALTH[URL]["ok"])
        self.assertEqual(watcher.SOURCE_HEALTH[URL]["error"], "HTTP 503")

    def test_bad_schema_cannot_report_a_healthy_empty_board(self):
        for payload in ([], {"content": [], "totalFound": False},
                        {"content": [{"id": "1", "name": []}], "totalFound": 1}):
            with self.subTest(payload=payload), patch.object(
                watcher.requests, "get", return_value=Mock(status_code=200, json=lambda: payload),
            ):
                self.assertEqual(watcher.fetch_smartrecruiters("Example"), [])
                self.assertFalse(watcher.SOURCE_HEALTH[URL]["ok"])

    def test_invalid_posting_ids_reject_the_entire_board(self):
        for job_id in ("1\0", "１２", "1" * 33, "1\n", "abc", "", 123, None):
            malformed = {**posting(2), "id": job_id}
            with self.subTest(job_id=job_id), patch.object(watcher.requests, "get", side_effect=[
                page(posting(1)), page(malformed),
            ]):
                self.assertEqual(watcher.fetch_smartrecruiters("Example"), [])
                self.assertFalse(watcher.SOURCE_HEALTH[URL]["ok"])
                self.assertEqual(watcher.SOURCE_HEALTH[URL]["error"], "Unexpected feed schema")

    def test_posting_id_length_boundaries(self):
        longest = "0" + "1" * 31
        with patch.object(watcher.requests, "get", side_effect=[page(posting("1"), posting(longest)), page()]):
            jobs = watcher.fetch_smartrecruiters("Example")
        self.assertEqual([job["id"] for job in jobs], ["smartrecruiters:Example:1", f"smartrecruiters:Example:{longest}"])
