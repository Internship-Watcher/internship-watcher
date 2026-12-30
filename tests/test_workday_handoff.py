import base64
import json
import tempfile
import threading
import unittest
import zlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

import watcher
import workday_fetch
import workday_results
from job_feeds import board_url
from source_health import (LAPTOP_RESULTS_ALERT_AFTER, build_health,
                           health_exit_code)
from workday_results import (MAX_RESULTS_BYTES, check_fresh, read_results_db,
                             validate_results, write_results_db)

BOARD = 'nvidia/NVIDIAExternalCareerSite/wd5'
COMPANY = {'name': 'NVIDIA', 'ats': 'workday', 'tenant': 'nvidia', 'site': 'NVIDIAExternalCareerSite', 'host': 'wd5'}
CFG = {'companies': [COMPANY], 'simplify': {'enabled': False}, 'jobright': {'enabled': False}, 'vanshb03': {'enabled': False}}


def sample(now=None) -> dict:
    return {'schema': 1, 'fetched_at': (now or datetime.now(timezone.utc)).isoformat(), 'boards': {
        BOARD: {'ok': True, 'error': None, 'jobs': [{'id': f'workday:{BOARD}:/job/A/B', 'title': 'Intern', 'location': '',
          'url': 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/A/B', 'posted_date': None}]}}}


class ResultsStorageTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime.now(timezone.utc)
        self.conn = MagicMock()
        self.conn.__enter__.return_value = self.conn
        db_patch = patch('workday_results._connect', return_value=self.conn)
        db_patch.start()
        self.addCleanup(db_patch.stop)

    def read(self, data):
        self.conn.execute.return_value.fetchone.return_value = (self.now, data)
        return read_results_db('unused', [BOARD], self.now)

    def test_writes_compressed_and_reads_both_formats(self):
        data = sample(self.now)
        self.assertEqual(self.read(data), data)
        self.conn.execute.return_value.rowcount = 1
        write_results_db('unused', data)
        stored = self.conn.execute.call_args.args[1]['data'].obj
        self.assertNotIn('boards', stored)
        self.assertEqual(self.read(stored), data)

    def test_compressed_data_still_validates_schema_and_freshness(self):
        for data, error in (({'schema': 1}, 'Invalid results envelope'),
                            (sample(self.now - timedelta(hours=3)), 'Stale results')):
            packed = zlib.compress(json.dumps(data).encode())
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                stamp = workday_results.parse_fetched_at(data.get('fetched_at', self.now.isoformat()))
                self.conn.execute.return_value.fetchone.return_value = (
                    stamp, {'zlib_b64': base64.b64encode(packed).decode()})
                read_results_db('unused', [BOARD], self.now)

    def test_rejects_invalid_or_mismatched_row_timestamp(self):
        data = sample(self.now)
        for stamp in (datetime.max.replace(tzinfo=timezone.utc), self.now.replace(tzinfo=None),
                      self.now - timedelta(minutes=1)):
            self.conn.execute.return_value.fetchone.return_value = (stamp, data)
            with self.subTest(stamp=stamp), self.assertRaisesRegex(ValueError, 'timestamp'):
                read_results_db('unused', [BOARD], self.now)

    def test_workday_snapshot_above_five_mib_round_trips(self):
        data = sample(self.now)
        job = data['boards'][BOARD]['jobs'][0]
        data['boards'][BOARD]['jobs'] = [
            {**job, 'title': 'Intern ' + 'A' * 480, 'location': 'B' * 480,
             'url': f"{job['url']}{i}", 'id': f"{job['id']}{i}"}
            for i in range(5000)
        ]
        self.assertGreater(len(json.dumps(data)), 5 * 1024 * 1024)
        self.conn.execute.return_value.rowcount = 1
        write_results_db('unused', data)
        stored = self.conn.execute.call_args.args[1]['data'].obj
        self.assertLess(len(json.dumps(stored)), 5 * 1024 * 1024)
        self.assertEqual(self.read(stored), data)

    def test_seven_mib_is_the_bounded_read_limit(self):
        packed = zlib.compress(b' ' * (7 * 1024 * 1024 + 1))
        with patch.object(workday_results, 'decompress_json', wraps=workday_results.decompress_json) as decode:
            with self.assertRaisesRegex(ValueError, 'Decompressed JSON too large'):
                self.read({'zlib_b64': base64.b64encode(packed).decode()})
        self.assertEqual(decode.call_args.args[1], 7 * 1024 * 1024)

    def test_text_postgres_cannot_store_is_rejected_on_write_and_read(self):
        # jsonb refused these before compression hid them from the database.
        for bad in ('Austin\ud800', 'Austin\x00'):
            data = sample(self.now) | {'note': [{'location': bad}]}
            with self.subTest(bad=ascii(bad)):
                self.conn.execute.reset_mock()
                with self.assertRaisesRegex(ValueError, 'text'):
                    write_results_db('unused', data)
                self.conn.execute.assert_not_called()
                packed = base64.b64encode(zlib.compress(json.dumps(data).encode())).decode()
                with self.assertRaisesRegex(ValueError, 'text'):
                    self.read({'zlib_b64': packed})

    def test_rejects_bomb_truncation_bad_base64_and_trailing_data(self):
        packed = zlib.compress(json.dumps(sample(self.now)).encode())
        invalid = {
            'too large': base64.b64encode(zlib.compress(b' ' * (MAX_RESULTS_BYTES + 1))).decode(),
            'truncated': base64.b64encode(packed[:-1]).decode(),
            'base64': '!!!!',
            'trailing': base64.b64encode(packed + b'extra').decode(),
        }
        for error, payload in invalid.items():
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                self.read({'zlib_b64': payload})


class HandoffTests(unittest.TestCase):
    def setUp(self):
        watcher.SOURCE_HEALTH.clear()
        self.addCleanup(watcher.SOURCE_HEALTH.clear)

    def test_block_skips_remaining_and_not_down(self):
        other = {**COMPANY, 'name': 'Other', 'tenant': 'other'}
        response = Mock(status_code=429, headers={'Retry-After': '7200'})
        with patch.dict('os.environ', {}, clear=True), patch.object(watcher.requests, 'post', return_value=response) as post:
            watcher.discover({**CFG, 'companies': [COMPANY, other]})
        self.assertEqual(post.call_count, 1)
        self.assertGreater(watcher.SOURCE_HEALTH[board_url('workday', BOARD)]['retry_at'], watcher.time.time() + 7000)
        health = build_health(watcher.SOURCE_HEALTH, {}, now=watcher.time.time()+20000, matching_jobs=0, new_jobs=0)
        self.assertEqual(health['stale_failed_sources'], 0)
        self.assertEqual(health['skipped_sources'], 2)
        self.assertEqual(health_exit_code(health), 0)

    def test_throttle(self):
        response = Mock(status_code=200, headers={}, json=lambda: {'total': 0, 'jobPostings': []})
        with patch.dict('os.environ', {}, clear=True), patch.object(watcher.requests, 'post', return_value=response) as post:
            watcher.discover(CFG)
            watcher.discover(CFG)
        self.assertEqual(post.call_count, 1)
        self.assertTrue(watcher.SOURCE_HEALTH[board_url('workday', BOARD)]['skipped'])

    def test_loader_fresh_stale_malformed_hostile_and_missing(self):
        current = {}
        def loader(boards):
            if 'data' not in current:
                raise LookupError('no row')  # e.g. the laptop has not written yet
            return check_fresh(json.loads(json.dumps(current['data'])), boards)
        with patch.object(watcher, 'WORKDAY_RESULTS_LOADER', loader), patch.object(watcher.requests, 'post') as post:
            current['data'] = sample()
            self.assertEqual(len(watcher.discover(CFG)), 1)
            cases: tuple[dict, ...] = (sample(datetime.now(timezone.utc)-timedelta(hours=3)), {'schema': 1}, sample())
            for data in cases:
                if 'boards' in data and data['fetched_at'] > (datetime.now(timezone.utc)-timedelta(hours=1)).isoformat():
                    data['boards'][BOARD]['jobs'][0]['url'] = 'https://nvidia.wd5.myworkdayjobs.com.evil.test/job/A'
                current['data'] = data
                self.assertEqual(watcher.discover(CFG), [])
                self.assertTrue(watcher.SOURCE_HEALTH[board_url('workday', BOARD)]['skipped'])
            del current['data']
            self.assertEqual(watcher.discover(CFG), [])
            post.assert_not_called()

    def test_results_tolerate_skew_and_removed_boards(self):
        from workday_results import check_fresh
        ahead = sample(datetime.now(timezone.utc) + timedelta(minutes=2))
        ahead['boards']['removed/Site/wd1'] = {'ok': True, 'error': None, 'jobs': []}
        result = check_fresh(ahead, [BOARD])
        self.assertEqual(set(result['boards']), {BOARD})
        with self.assertRaises(ValueError):
            check_fresh(sample(datetime.now(timezone.utc) + timedelta(minutes=10)), [BOARD])

    def test_laptop_reader_marks_a_false_complete_board_as_truncated(self):
        data = sample()
        data['boards'][BOARD].update(truncated=False, total=2)
        with patch.object(watcher, 'WORKDAY_RESULTS_LOADER', lambda boards: check_fresh(data, boards)), \
             patch.object(watcher.requests, 'post') as post:
            self.assertEqual(len(watcher.discover(CFG)), 1)
        post.assert_not_called()
        self.assertTrue(watcher.SOURCE_HEALTH[board_url('workday', BOARD)]['truncated'])

    def test_results_reject_wrong_ids_and_control_characters_in_urls(self):
        for field, value in (('url', 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/A/B\n'),
                             ('url', 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/A\t/B'),
                             ('id', f'workday:{BOARD}:/job/A/Other')):
            data = sample()
            data['boards'][BOARD]['jobs'][0][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                validate_results(data, [BOARD])

    def test_reader_quarantines_bad_job_and_suppresses_closures(self):
        data = sample()
        result = data['boards'][BOARD]
        good = result['jobs'][0]
        bad = {**good, 'title': 'x' * 501, 'id': good['id'] + '2', 'url': good['url'] + '2'}
        result.update(jobs=[good, bad], truncated=True, checks={bad['id']: 'removed'})
        validate_results(data, [BOARD])
        self.assertEqual(result['jobs'], [good])
        self.assertTrue(result['truncated'])
        self.assertFalse(result.get('checks'))

    def test_laptop_publishes_good_jobs_with_an_overlong_title(self):
        response = Mock(status_code=200, headers={}, json=lambda: {'total': 2, 'jobPostings': [
            {'externalPath': '/job/A/B', 'title': 'Intern', 'locationsText': 'USA'},
            {'externalPath': '/job/A/C', 'title': 'Intern ' + 'x' * 500, 'locationsText': 'USA'},
        ]})
        with patch.object(watcher.requests, 'post', return_value=response), \
                patch.object(workday_fetch, 'load_backoff', return_value={'blocks': 0, 'retry_at': 0}):
            result = workday_fetch.collect(CFG)['boards'][BOARD]
        self.assertEqual(result['jobs'][0]['title'], 'Intern')
        self.assertTrue(all(len(job['title']) <= 500 for job in result['jobs']))
        self.assertTrue(result['truncated'] or len(result['jobs']) == 2)

    def test_laptop_quarantines_db_invalid_text_in_each_listing_field(self):
        good = {'externalPath': '/job/A/B', 'title': 'Intern', 'locationsText': 'USA', 'postedOn': 'Today'}
        for field in good:
            for char in ('\0', '\ud800'):
                with self.subTest(field=field, char=repr(char)):
                    bad = {**good, 'externalPath': '/job/A/C'}
                    bad[field] += char
                    response = Mock(status_code=200, headers={}, json=lambda: {
                        'total': 2, 'jobPostings': [good, bad]})
                    with patch.object(watcher.requests, 'post', return_value=response), \
                         patch.object(workday_fetch, 'load_backoff', return_value={'blocks': 0, 'retry_at': 0}):
                        result = workday_fetch.collect(CFG)['boards'][BOARD]
                    self.assertTrue(result['ok'] and result['truncated'])
                    self.assertEqual([job['id'].rsplit(':', 1)[1] for job in result['jobs']], ['/job/A/B'])

    def test_board_deadline_fails_unfinished_and_unstarted_boards(self):
        other = {**COMPANY, 'name': 'Other', 'tenant': 'other'}
        elapsed = 0

        def response(*args, **kwargs):
            nonlocal elapsed
            elapsed = 14 * 60
            return Mock(status_code=200, headers={}, json=lambda: {'total': 0, 'jobPostings': []})

        with patch.object(watcher.requests, 'post', side_effect=response) as post, \
                patch.object(workday_fetch, 'load_backoff', return_value={'blocks': 0, 'retry_at': 0}), \
                patch.object(workday_fetch.time, 'monotonic', side_effect=lambda: elapsed), \
                patch.object(workday_fetch.time, 'sleep'):
            data = workday_fetch.collect({**CFG, 'companies': [COMPANY, other]}, workers=1)
        self.assertEqual(post.call_count, 1)
        for result in data['boards'].values():
            self.assertFalse(result['ok'])
            self.assertIn('deadline', result['error'].lower())

    def test_board_deadline_allows_publication_before_request_returns(self):
        entered, release, returned = (threading.Event() for _ in range(3))

        def fetch(*args):
            entered.set()
            release.wait(timeout=2)
            returned.set()
            return BOARD, {'ok': True, 'error': None, 'jobs': [], 'truncated': True}, {}

        try:
            with patch.object(workday_fetch, '_fetch_board', side_effect=fetch), \
                    patch.object(workday_fetch, 'BOARD_BUDGET', 0.2), \
                    patch.object(workday_fetch, 'load_backoff', return_value={'blocks': 0, 'retry_at': 0}):
                result = workday_fetch.collect(CFG)['boards'][BOARD]
                self.assertTrue(entered.is_set())
                self.assertFalse(returned.is_set())
                self.assertFalse(result['ok'])
        finally:
            release.set()
            returned.wait(timeout=2)

    def test_retry_after_is_capped(self):
        response = Mock(status_code=429, headers={'Retry-After': str(30 * 24 * 3600)})
        with patch.dict('os.environ', {}, clear=True), patch.object(watcher.requests, 'post', return_value=response):
            watcher.discover(CFG)
        retry_at = watcher.SOURCE_HEALTH[board_url('workday', BOARD)]['retry_at']
        self.assertLessEqual(retry_at, watcher.time.time() + watcher.WORKDAY_MAX_RETRY_AFTER + 1)

    def test_cloudflare_html(self):
        response = Mock(status_code=403, headers={'Server': 'cloudflare', 'Content-Type': 'text/html'})
        with patch.dict('os.environ', {}, clear=True), patch.object(watcher.requests, 'post', return_value=response):
            watcher.discover(CFG)
        self.assertTrue(watcher.SOURCE_HEALTH[board_url('workday', BOARD)]['skipped'])

    def test_collect_schema_and_out_file(self):
        response = Mock(status_code=200, headers={}, json=lambda: {'total': 0, 'jobPostings': []})
        with patch.object(watcher.requests, 'post', return_value=response):
            data = workday_fetch.collect(CFG)
        validate_results(data, [BOARD])
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'out' / 'workday_jobs.json'
            workday_fetch.atomic_write(path, data)
            self.assertEqual(json.loads(path.read_text()), data)

    def test_cli_rejects_removed_push_option(self):
        with self.assertRaises(SystemExit), patch('sys.stderr'):
            workday_fetch.main(['--push', 'somewhere'])


class LaptopPagingAndBackoffTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name) / 'backoff.json'
        watcher.SOURCE_HEALTH.clear()
        self.addCleanup(watcher.SOURCE_HEALTH.clear)

    @staticmethod
    def page(offset):
        return Mock(status_code=200, headers={}, json=lambda: {
            'total': 300,
            'jobPostings': [{'externalPath': f'/job/A/{i}', 'title': 'Intern',
                             'locationsText': 'USA'} for i in range(offset, offset + 20)]})

    def test_validate_max_pages(self):
        from project_config import validate_config
        for value in (1, 5, 10, 20):
            validate_config({'companies': [{**COMPANY, 'max_pages': value}]})
        for value in (0, 21, -1, True, 2.5, '5', None):
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_config({'companies': [{**COMPANY, 'max_pages': value}]})

    def test_laptop_defaults_override_and_early_stop(self):
        def response(*args, **kwargs):
            return self.page(kwargs['json']['offset'])
        for company, expected in ((COMPANY, 5), ({**COMPANY, 'max_pages': 10}, 10),
                                  ({**COMPANY, 'max_pages': 1}, 1)):
            with self.subTest(expected=expected), patch.object(watcher.requests, 'post', side_effect=response) as post, patch.object(watcher.time, 'sleep') as sleep:
                data = workday_fetch.collect({'companies': [company]}, backoff_path=self.state)
                self.assertEqual(post.call_count, expected)
                self.assertEqual(len(data['boards'][BOARD]['jobs']), expected * 20)
                self.assertEqual(sleep.call_count, expected - 1)
                self.assertTrue(all(call.args == (1,) for call in sleep.call_args_list))
        with patch.object(watcher.requests, 'post', return_value=Mock(status_code=200, headers={}, json=lambda: {'total': 0, 'jobPostings': []})) as post:
            workday_fetch.collect({'companies': [COMPANY]}, backoff_path=self.state)
            self.assertEqual(post.call_count, 1)

    def test_backoff_persistence_stops_requests_and_resets(self):
        other = {**COMPANY, 'tenant': 'other'}
        cfg = {'companies': [COMPANY, other]}
        block = Mock(status_code=429, headers={'Retry-After': '4000'})
        with patch('time.time', return_value=10000), patch.object(watcher.requests, 'post', return_value=block) as post, patch.object(watcher.time, 'sleep'):
            result = workday_fetch.collect(cfg, backoff_path=self.state)
            self.assertEqual(post.call_count, 1)
            self.assertFalse(result['boards']['other/NVIDIAExternalCareerSite/wd5']['ok'])
            self.assertEqual(json.loads(self.state.read_text()), {'blocks': 1, 'retry_at': 14000})
            self.assertIsNone(workday_fetch.collect(cfg, backoff_path=self.state))
            self.assertEqual(post.call_count, 1)
        block.headers = {'Retry-After': '0'}
        with patch('time.time', return_value=14000), patch.object(watcher.requests, 'post', return_value=block), patch.object(watcher.time, 'sleep'):
            workday_fetch.collect(cfg, backoff_path=self.state)
        self.assertEqual(json.loads(self.state.read_text()), {'blocks': 2, 'retry_at': 17600})
        good = Mock(status_code=200, headers={}, json=lambda: {'total': 0, 'jobPostings': []})
        with patch('time.time', return_value=17600), patch.object(watcher.requests, 'post', return_value=good), patch.object(watcher.time, 'sleep'):
            workday_fetch.collect(cfg, backoff_path=self.state)
        self.assertEqual(json.loads(self.state.read_text()), {'blocks': 0, 'retry_at': 0})

    def test_backoff_cap_and_dry_run(self):
        workday_fetch.atomic_write(self.state, {'blocks': 10, 'retry_at': 0})
        block = Mock(status_code=403, headers={'Server': 'cloudflare', 'Content-Type': 'text/html'})
        with patch('time.time', return_value=10000), patch.object(watcher.requests, 'post', return_value=block):
            workday_fetch.collect({'companies': [COMPANY]}, backoff_path=self.state, dry_run=True)
            self.assertEqual(json.loads(self.state.read_text())['blocks'], 10)
            workday_fetch.collect({'companies': [COMPANY]}, backoff_path=self.state)
        self.assertEqual(json.loads(self.state.read_text()), {'blocks': 11, 'retry_at': 31600})


if __name__ == '__main__':
    unittest.main()


class LaptopDatabaseSourceTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(setattr, watcher, "WORKDAY_RESULTS_LOADER", None)
        watcher.SOURCE_HEALTH.clear()
        self.cfg = {"companies": [{"name": "NVIDIA", "ats": "workday", "tenant": "nvidia",
                                   "site": "NVIDIAExternalCareerSite", "host": "wd5"}],
                    "include_keywords": ["intern"], "terms": [], "simplify": {"enabled": False}}
        self.board = "nvidia/NVIDIAExternalCareerSite/wd5"

    def test_loader_results_are_used_without_direct_fetch(self):
        path = "/job/US-CA/Software-Intern_JR1"
        job = {"id": f"workday:{self.board}:{path}", "title": "Software Intern", "location": "Santa Clara, CA",
               "url": f"https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite{path}", "posted_date": None}
        data = sample()
        data["boards"][self.board]["jobs"] = [job]
        watcher.WORKDAY_RESULTS_LOADER = lambda boards: data
        with patch.object(watcher, "fetch_workday") as direct:
            found = watcher.discover(self.cfg)
        direct.assert_not_called()
        self.assertEqual([j["title"] for j in found], ["Software Intern"])

    def test_loader_failure_skips_workday_quietly(self):
        def broken(boards):
            raise RuntimeError("relation does not exist")
        watcher.WORKDAY_RESULTS_LOADER = broken
        with patch.object(watcher, "fetch_workday") as direct:
            found = watcher.discover(self.cfg)
        direct.assert_not_called()
        self.assertEqual(list(found), [])
        record = watcher.SOURCE_HEALTH[watcher.board_url("workday", self.board)]
        self.assertTrue(record["skipped"])
        self.assertEqual(record["error"], "laptop results stale")

    def test_prolonged_missing_results_alert_in_health_without_failing_pipeline(self):
        url = "workday:laptop-results"
        now = watcher.time.time()
        watcher.SOURCE_HEALTH[url] = {
            "ok": False, "skipped": True,
            "laptop_unavailable_since": now - LAPTOP_RESULTS_ALERT_AFTER - 60,
        }
        watcher.WORKDAY_RESULTS_LOADER = Mock(side_effect=LookupError("no row"))
        watcher.discover(self.cfg)
        health = build_health(
            watcher.SOURCE_HEALTH, {}, now=now, matching_jobs=0, new_jobs=0,
        )
        self.assertEqual(health["failed_sources"], 1)
        self.assertEqual(health["stale_failed_sources"], 1)
        self.assertEqual(health_exit_code(health), 0)
        self.assertFalse(health["sources"][url]["ok"])

    def test_stale_results_start_alert_clock_after_freshness_window(self):
        from workday_results import StaleResultsError, check_fresh
        fetched = datetime.now(timezone.utc) - timedelta(hours=20)
        with self.assertRaises(StaleResultsError) as raised:
            check_fresh(sample(fetched), [self.board])
        self.assertEqual(raised.exception.unavailable_since,
                         fetched.timestamp() + 3 * 3600)

    def test_workday_source_is_validated(self):
        from project_config import validate_config
        with self.assertRaises(ValueError):
            validate_config({**self.cfg, "workday_source": "cloud"})
