import json
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import Mock, patch

import watcher
from job_utils import canonical_url, job_identity, job_terms, term_matches, load_json
from project_config import validate_config


def job(jid='greenhouse:example:123', **kwargs) -> dict[str, Any]:
    return dict(id=jid, company='Example', title='SWE Intern', location='Austin, TX',
                url='https://boards.greenhouse.io/example/jobs/123', **kwargs)


class UnknownSeasonTests(unittest.TestCase):
    def test_configured_2028_and_older_seasons(self):
        config = json.loads(Path("config.json").read_text())
        for terms in (config["terms"], config["simplify"]["terms"]):
            self.assertTrue(term_matches({"title": "Software Intern Summer 2028"}, terms))
            self.assertFalse(term_matches({"title": "Software Intern Summer 2026"}, terms))

    def test_year_first_season_is_checked_before_unknown_year_fallback(self):
        wanted = ["Fall 2026", "Summer 2027"]
        for title in ("Software Intern Summer 2026", "2026 Summer Software Intern"):
            with self.subTest(title=title):
                self.assertFalse(term_matches({"title": title}, wanted))
        self.assertTrue(term_matches({"title": "2026/Autumn Software Intern"}, wanted, keep_unknown=False))

    def test_na_is_an_unknown_season_not_a_mismatch(self):
        j = {'title': 'Firmware Intern', 'terms': ['N/A']}
        self.assertEqual(job_terms(j), [])
        self.assertTrue(term_matches(j, ['Summer 2027']))
        self.assertFalse(term_matches(j, ['Summer 2027'], keep_unknown=False))
        self.assertFalse(term_matches({**j, 'terms': ['Summer 2026']}, ['Summer 2027']))
        self.assertFalse(term_matches({**j, 'title': 'Firmware Intern 2026'}, ['Summer 2027']))
        self.assertTrue(term_matches({**j, 'terms': ['N/A', 'Summer 2027']}, ['Summer 2027']))


class CleanJobTests(unittest.TestCase):
    def test_normalizes_nulls_controls_and_schemes(self):
        from job_utils import clean_job
        cleaned = clean_job({'id': 'a', 'company': None, 'title': 'SWE\nIntern\x00', 'location': None,
                             'url': 'ftp://x.example/1', 'terms': ['Summer 2027']})
        self.assertEqual((cleaned['company'], cleaned['title'], cleaned['location'], cleaned['url']),
                         ('', 'SWE Intern', '', ''))
        self.assertEqual(cleaned['terms'], ['Summer 2027'])
        self.assertEqual(clean_job({'id': 'b', 'title': ' '})['title'], 'Untitled')

    def test_links_that_differ_only_by_www_or_an_end_slash_share_one_identity(self):
        def identity(url):
            return job_identity({'id': 'x', 'url': url})
        self.assertEqual(identity('https://www.amazon.jobs/en/jobs/1/swe'), identity('https://amazon.jobs/en/jobs/1/swe'))
        self.assertEqual(identity('https://daycos.bamboohr.com/careers/32/'), identity('https://daycos.bamboohr.com/careers/32'))
        self.assertNotEqual(identity('https://a.com/jobs?id=1'), identity('https://a.com/jobs?id=2'))
        self.assertNotEqual(identity('https://a.com/#/jobs/1'), identity('https://a.com/#/jobs/2'))
        self.assertEqual(canonical_url('https://www.a.com/jobs/1/'), 'https://www.a.com/jobs/1/')

    def test_valid_job_identity_is_unchanged(self):
        from job_utils import clean_job
        j = job()
        self.assertEqual(job_identity(clean_job(j)), job_identity(j))


class KeywordTests(unittest.TestCase):
    INCLUDE = ["intern", "internship", "co-op", "coop"]
    EXCLUDE = ["internal", "sales", "marketing", "mba", " mba", "mba ", "ph.d", "hr intern"]

    def check(self, title):
        return watcher.matches(title, self.INCLUDE, self.EXCLUDE)

    def test_intern_is_a_whole_word(self):
        for title in ("Software Engineer Intern", "Software Engineering Interns",
                      "Data Science Intern, Summer 2027", "Backend Co-op", "SWE Internship"):
            self.assertTrue(self.check(title), title)
        for title in ("International Payments Engineer", "Internet Infrastructure Engineer",
                      "Internal Tools Engineer"):
            self.assertFalse(self.check(title), title)

    def test_exclusions_do_not_hide_engineering_roles(self):
        self.assertTrue(self.check("Salesforce Developer Intern"))
        self.assertFalse(self.check("Sales Intern"))
        self.assertFalse(self.check("Marketing Intern"))
        self.assertFalse(self.check("MBA Intern"))
        self.assertFalse(self.check("HR Intern"))
        self.assertFalse(self.check("PH.D. Research Intern"))

    def test_missing_title_and_empty_lists(self):
        self.assertFalse(watcher.matches(None, self.INCLUDE, self.EXCLUDE))
        self.assertFalse(watcher.matches("SWE Intern", [], []))
        self.assertTrue(watcher.matches("SWE Intern", self.INCLUDE, []))


class IdentityTests(unittest.TestCase):
    def test_smartrecruiters_feed_and_board_share_canonical_url_and_identity(self):
        board = {"id": "smartrecruiters:Example:744000000123456",
                 "url": "https://jobs.smartrecruiters.com/Example/744000000123456"}
        feed = {"id": "simplify:123",
                "url": board["url"] + "-software-intern/?utm_source=list"}
        self.assertEqual(canonical_url(feed["url"]), canonical_url(board["url"]))
        self.assertEqual(job_identity(feed), job_identity(board))
        self.assertEqual(job_identity(feed), "smartrecruiters:example:744000000123456")
        other = {**feed, "url": feed["url"].replace("123456", "123457")}
        self.assertNotEqual(job_identity(feed), job_identity(other))

    def test_preserves_job_query_and_fragments(self):
        url = 'https://careers.example.com/job?gh_jid=123&utm_source=mail&lang=en#/apply'
        clean = canonical_url(url)
        self.assertIn('gh_jid=123', clean)
        self.assertIn('lang=en', clean)
        self.assertTrue(clean.endswith('#/apply'))
        self.assertNotIn('utm_source', clean)
        self.assertNotEqual(clean, canonical_url(url.replace('123', '456')))

    def test_greenhouse_custom_domain_and_native_identity(self):
        j = job()
        other = {**j, 'url': 'https://careers.example.com/job?gh_jid=123'}
        self.assertEqual(job_identity(j), job_identity(other))

    def test_an_encoded_null_in_a_job_link_never_reaches_the_identity(self):
        for bad in ('521%00', '%00521', '5%0021'):
            with self.subTest(bad):
                j = {**job(), 'url': f'https://careers.example.com/job?gh_jid={bad}'}
                self.assertEqual(job_identity(j), 'url:' + canonical_url(j['url']))

    def test_term_filter_all_sources_and_unknown(self):
        j = job()
        j['title'] = 'Summer 2026 SWE Intern'
        self.assertFalse(term_matches(j, ['Summer 2027']))
        j['title'] = 'SWE Intern'
        self.assertTrue(term_matches(j, ['Summer 2027']))
        self.assertFalse(term_matches(j, ['Summer 2027'], False))
        j['terms'] = ['Summer 2027']
        self.assertTrue(term_matches(j, ['Summer 2027']))

    def test_known_wrong_year_is_not_unknown(self):
        j = {**job(), "title": "2026 Software Engineering Intern"}
        self.assertFalse(term_matches(j, ["Summer 2027"]))

    def test_missing_file_uses_the_default_but_a_corrupt_one_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'state.json'
            self.assertEqual(load_json(path, []), [])
            path.write_text('{')
            with self.assertRaises(json.JSONDecodeError):
                load_json(path, [])


class SourceReadingTests(unittest.TestCase):
    def setUp(self):
        watcher.SOURCE_HEALTH.clear()
        self.addCleanup(watcher.SOURCE_HEALTH.clear)

    def test_null_feed_fields_do_not_crash_discovery(self):
        board = [{'id': 'lever:x:1', 'title': None, 'location': None, 'url': 'javascript:alert(1)'},
                 {'id': 'lever:x:2', 'title': 'SWE Intern', 'location': None, 'url': 'https://x.example/2'}]
        cfg = {'companies': [{'name': 'X', 'ats': 'lever', 'board': 'x'}], 'include_keywords': ['intern'],
               'simplify': {'enabled': False}}
        with patch.dict(watcher.ATS_FETCHERS, {'lever': lambda board_name: board}):
            found = watcher.discover(cfg)
        self.assertEqual([j['id'] for j in found], ['lever:x:2'])
        self.assertEqual(found[0]['location'], '')

    def test_source_failure_reported(self):
        watcher.SOURCE_HEALTH.clear()
        with patch.object(watcher.requests, 'get', return_value=Mock(status_code=404)):
            self.assertIsNone(watcher.get('https://example.invalid/jobs'))
        self.assertFalse(watcher.SOURCE_HEALTH['https://example.invalid/jobs']['ok'])

    def test_malformed_feed_schema_is_failure_not_empty_success(self):
        url = 'https://example.invalid/jobs'
        watcher.SOURCE_HEALTH[url] = {'last_success': 42, 'ok': True}
        with patch.object(watcher, 'get', return_value={'unexpected': []}):
            self.assertEqual(watcher.source_items(url, 'jobs'), [])
        self.assertFalse(watcher.SOURCE_HEALTH[url]['ok'])
        self.assertEqual(watcher.SOURCE_HEALTH[url]['last_success'], 42)

    def test_malformed_schema_preserves_outage_age_across_http_success(self):
        url = 'https://example.invalid/jobs'
        watcher.SOURCE_HEALTH[url] = {'last_success': 42, 'ok': False, 'failing_since': 50}
        response = Mock(status_code=200)
        response.json.return_value = {'unexpected': []}
        with patch.object(watcher.requests, 'get', return_value=response):
            self.assertEqual(watcher.source_items(url, 'jobs'), [])
        self.assertEqual(watcher.SOURCE_HEALTH[url]['last_success'], 42)
        self.assertEqual(watcher.SOURCE_HEALTH[url]['failing_since'], 50)

    def test_invalid_config_rejected(self):
        with self.assertRaises(ValueError):
            validate_config({'companies': [], 'dedup_days': -1})
        with self.assertRaises(ValueError):
            validate_config({'companies': [], 'terms': 'Summer 2027'})

class WorkdayHostCheckTests(unittest.TestCase):
    """A Workday 429 is a skip only when the host really is Workday."""

    def setUp(self):
        watcher.SOURCE_HEALTH.clear()

    @patch('watcher.time.sleep')
    @patch('watcher.requests.post')
    def test_workday_lookalike_url_is_not_treated_as_workday(self, post, sleep):
        post.return_value = Mock(status_code=429, headers={'Retry-After': '0'})
        url = 'https://evil.example/.myworkdayjobs.com/wday/cxs/x/y/jobs'
        self.assertIsNone(watcher.fetch(url, post_json={}))
        self.assertNotIn('skipped', watcher.SOURCE_HEALTH[url])

    @patch('watcher.time.sleep')
    @patch('watcher.requests.post')
    def test_real_workday_host_429_is_a_skip(self, post, sleep):
        post.return_value = Mock(status_code=429, headers={'Retry-After': '0'})
        url = 'https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/careers/jobs'
        self.assertIsNone(watcher.fetch(url, post_json={}))
        self.assertTrue(watcher.SOURCE_HEALTH[url]['skipped'])


if __name__ == '__main__':
    unittest.main()


class FetchRetryAfterTest(unittest.TestCase):
    @patch('watcher.time.sleep')
    @patch('watcher.requests.get')
    def test_429_honors_retry_after_with_cap(self, get, sleep):
        get.side_effect = [Mock(status_code=429, headers={'Retry-After': '7'}),
                           Mock(status_code=503, headers={'Retry-After': '9999'}),
                           Mock(status_code=200, headers={}, json=lambda: [1])]
        self.assertEqual(watcher.fetch('https://boards-api.example/x'), [1])
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [7, watcher.MAX_RETRY_AFTER])

    @patch('watcher.time.sleep')
    @patch('watcher.requests.get')
    def test_5xx_without_retry_after_uses_exponential_backoff(self, get, sleep):
        get.side_effect = [Mock(status_code=500, headers={}), Mock(status_code=200, headers={}, json=lambda: [1])]
        self.assertEqual(watcher.fetch('https://boards-api.example/y'), [1])
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [1])


class LocationTrimTests(unittest.TestCase):
    def setUp(self):
        self.cfg = json.loads(Path('config.json').read_text())

    def test_foreign_locations_and_codes(self):
        for location in ('SGP - Woodlands', 'Hsinchu City', 'CH - Adliswil', 'Penang,MYS', 'MYS - Penang',
                         'FI Tampere', 'Heredia, Heredia, Costa Rica', 'Belgrade', 'Dresden,DEU',
                         'NLD - North Brabant - Eindhoven', '(CAN) SK REGINA 03076 WM SUPERCENTER',
                         'Bucharest', 'Turkey, Istanbul, Bilisim Vadisi', 'Yokneam', 'Reykjavík',
                         'Iasi Office', 'Guadalajara Office', 'Gift City', 'Cardiff, Wales', 'Basel'):
            with self.subTest(location=location):
                self.assertTrue(watcher.location_excluded(location, self.cfg['exclude_locations']))

    def test_us_and_unknown_locations_stay(self):
        for location in ('London, UK, Houston, TX', 'Canada, Santa Clara, CA, United States', 'Dublin, OH',
                         'Vancouver, Washington, United States of America', 'Vancouver, Washington',
                         'Malta, New York', 'Jamaica, New York', 'Athens, Georgia', 'Norway, Maine',
                         'New Mexico', 'Albuquerque, New Mexico', 'Lebanon, NH', 'Peru, IN', 'Jordan, MN',
                         'Georgia', 'Puerto Rico', 'New Jersey', 'New England', 'Seattle AND Boston',
                         'Remote EST', 'AUS Office', 'you can work anywhere',
                         '2 Locations', 'Hybrid', 'In-Office', '', 'unknown'):
            with self.subTest(location=location):
                self.assertFalse(watcher.location_excluded(location, self.cfg['exclude_locations']))

    def test_us_city_abbreviations_keep_mixed_locations(self):
        for location in ('London, UK, NYC', 'Dubai - United Arab Emirates, NYC', 'SF, Munich, Germany',
                         'London, UK, Remote in India, SF, Jaipur, Rajasthan, India'):
            with self.subTest(location=location):
                self.assertFalse(watcher.location_excluded(location, self.cfg['exclude_locations']))

    def test_state_name_must_follow_a_comma(self):
        self.assertTrue(watcher.location_excluded('Tijuana, Baja California, Mexico', self.cfg['exclude_locations']))

    def test_skillbridge_is_excluded(self):
        self.assertFalse(watcher.matches('SkillBridge Software Intern', self.cfg['include_keywords'], self.cfg['exclude_keywords']))
