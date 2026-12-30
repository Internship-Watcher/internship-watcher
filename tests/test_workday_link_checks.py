import json
import unittest
from datetime import datetime, timezone
from unittest.mock import Mock, call, patch

import db
import watcher
import workday_fetch
import workday_results

ID = 'vanshb03:first'
PEER = 'vanshb03:peer'
URL = 'https://acme.wd12.myworkdayjobs.com/en-US/Acme_Careers/job/New-York/Intern_R123'
CXS = 'https://acme.wd12.myworkdayjobs.com/wday/cxs/acme/Acme_Careers/job/New-York/Intern_R123'
CONFIG = {'companies': [], 'workday_link_checks': True, 'vanshb03': {'enabled': True}}


class WorkdayLinkTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(workday_fetch, 'load_backoff', return_value={'blocks': 0, 'retry_at': 0}))
        self.enterContext(patch.object(workday_fetch, 'load_workday_state', return_value={'cursor': ''}))
        self.get = self.enterContext(patch.object(watcher.requests, 'get'))
        self.sleep = self.enterContext(patch.object(workday_fetch.time, 'sleep'))
        self.save = self.enterContext(patch.object(workday_fetch, 'atomic_write'))
        self.state = {'cursor': ''}

    def collect(self, candidates, config=CONFIG):
        with patch.object(workday_fetch, 'read_link_check_candidates_db', side_effect=candidates) as read:
            data = workday_fetch.collect(config, database_url='unused', link_state=self.state)
        return data, read

    def test_only_reconstructed_workday_endpoints_are_requested(self):
        invalid = [
            URL.replace('https:', 'http:'),
            URL.replace('acme.wd12', 'acme.other.wd12'),
            URL.replace('wd12', 'wd'),
            URL.replace('.com/', '.com.evil.test/'),
            URL.replace('.com/', '.com./'),
            URL.replace('.com/', '.com:443/'),
            URL.replace('acme.wd12', 'user@acme.wd12'),
            URL.replace('acme.wd12', 'evil.test@acme.wd12'),
            URL.replace('en-US', 'another-site'),
            URL.replace('Acme_Careers', '%2e%2e'),
            URL.replace('New-York', '%2e%2e'),
            URL.replace('New-York', 'New%2fYork'),
            URL.replace('New-York', 'New%00York'),
            URL.replace('New-York', 'New\\York'),
            URL.replace('New-York/', ''),
            URL + '?redirect=https://evil.test',
            URL + '#apply',
            URL + '\n',
        ]
        self.get.return_value = Mock(status_code=404, headers={'Content-Type': 'application/json'})
        self.get.return_value.json.return_value = {'httpStatus': 404, 'errorCode': 'S21'}
        for bad_url in invalid:
            with self.subTest(url=bad_url):
                data, _ = self.collect([[(ID, bad_url)]])
                self.assertNotIn('link_checks', data)
        data, _ = self.collect([[(ID, URL), (PEER, URL.replace('/en-US', ''))]])
        self.assertEqual(data['link_checks'], {
            ID: {'url': URL, 'status': 'removed'},
            PEER: {'url': URL.replace('/en-US', ''), 'status': 'removed'},
        })
        self.assertEqual(self.get.call_args_list, [
            call(CXS, headers=watcher.HEADERS, timeout=10, allow_redirects=False),
            call(CXS, headers=watcher.HEADERS, timeout=10, allow_redirects=False),
        ])
        self.assertEqual(self.sleep.call_args_list, [call(1), call(1)])

    def test_workday_block_stops_link_checks_and_starts_backoff(self):
        self.get.return_value = Mock(status_code=429, headers={'Retry-After': '2400'})
        with patch.object(workday_fetch.time, 'time', return_value=10_000), \
             patch.object(workday_fetch, 'check_jobright', return_value={'jobright:ab': 'live'}) as jobright, \
             patch.object(workday_fetch, 'read_link_check_candidates_db',
                          return_value=[(ID, URL), (PEER, URL)]) as read:
            self.get.side_effect = lambda *args, **kwargs: (
                jobright.assert_called_once() or self.get.return_value)
            data = workday_fetch.collect({**CONFIG, 'jobright': {'enabled': True}}, database_url='unused',
                                         link_state=self.state, jobright_state={'retry_at': 0})
        self.assertEqual(data['link_checks'], {ID: {'url': URL, 'status': 'unknown'}})
        read.assert_called_once()
        self.get.assert_called_once()
        self.save.assert_called_once_with(workday_fetch.BACKOFF_PATH, {'blocks': 1, 'retry_at': 12_400})

    def test_blocked_link_advances_the_rotation_cursor(self):
        with patch.object(workday_fetch, 'probe_job', return_value=('unknown', 20_000)):
            self.collect([[(ID, URL), (PEER, URL)]])
        self.assertEqual(self.state['cursor'], ID)

    def test_earlier_workday_block_saves_backoff_before_jobright_once(self):
        def block(boards, database_url, state, blocked, **kwargs):
            blocked.set()
            return 12_400

        def jobright(*args, **kwargs):
            self.save.assert_called_once_with(workday_fetch.BACKOFF_PATH, {'blocks': 1, 'retry_at': 12_400})
            return {'jobright:ab': 'live'}

        with patch.object(workday_fetch, 'check_missing', side_effect=block), \
             patch.object(workday_fetch, 'check_jobright', side_effect=jobright) as check_jobright, \
             patch.object(workday_fetch, 'read_link_check_candidates_db') as read, \
             patch.object(workday_fetch.time, 'time', return_value=10_000):
            config = {**CONFIG, 'jobright': {'enabled': True}}
            workday_fetch.collect(config, database_url='unused', link_state=self.state, jobright_state={})
        check_jobright.assert_called_once()
        self.save.assert_called_once()
        read.assert_not_called()

    def test_link_checks_are_skipped_after_an_earlier_block(self):
        def block(boards, database_url, state, blocked, **kwargs):
            blocked.set()
            return 0

        with patch.object(workday_fetch, 'check_missing', side_effect=block):
            data, read = self.collect([])
        self.assertNotIn('link_checks', data)
        read.assert_not_called()
        self.get.assert_not_called()

    def test_disabled_by_default(self):
        data, read = self.collect([], {'companies': []})
        self.assertNotIn('link_checks', data)
        read.assert_not_called()
        self.get.assert_not_called()

    def test_disabled_vansh_feed_skips_link_probes_and_preserves_cursor(self):
        config = {**CONFIG, 'vanshb03': {'enabled': False}}
        state = {'cursor': PEER}
        self.state = state.copy()
        with patch.object(workday_fetch, 'probe_job', return_value=('live', None)) as probe:
            data, read = self.collect([[(ID, URL)]], config)
        self.assertNotIn('link_checks', data)
        self.assertEqual(self.state, state)
        read.assert_not_called()
        probe.assert_not_called()

    def test_disabled_vansh_feed_skips_loading_and_saving_the_cursor(self):
        config = {**CONFIG, 'vanshb03': {'enabled': False}}
        config_path = Mock()
        config_path.read_text.return_value = json.dumps(config)
        with patch.object(watcher, 'CONFIG_PATH', config_path), \
             patch.dict(workday_fetch.os.environ, {'WORKDAY_DATABASE_URL': 'unused'}), \
             patch.object(workday_fetch, 'write_results_db') as publish, \
             patch.object(workday_fetch, 'read_link_check_candidates_db', return_value=[]), \
             patch.object(workday_fetch, 'load_link_state', return_value=self.state) as load:
            self.assertEqual(workday_fetch.main(['--db']), 0)
        load.assert_not_called()
        self.save.assert_not_called()
        publish.assert_called_once()

    def test_ten_per_run_rotate_using_the_saved_cursor(self):
        ids = [f'vanshb03:{i:02}' for i in range(12)]

        def candidates(url, cursor, removed):
            self.assertEqual(removed, [])
            ordered = sorted(ids, key=lambda job_id: (job_id <= cursor, job_id))
            return [(job_id, URL) for job_id in ordered[:10]]

        with patch.object(workday_fetch, 'probe_job', return_value=('live', None)):
            first, _ = self.collect(candidates)
            self.assertEqual(self.state['cursor'], ids[9])
            self.state = dict(self.state)
            second, _ = self.collect(candidates)
        self.assertEqual(list(first['link_checks']), ids[:10])
        self.assertEqual(list(second['link_checks']), ids[10:] + ids[:8])

    def test_deadline_includes_the_delay_before_the_probe(self):
        with patch.object(workday_fetch.time, 'monotonic', return_value=0) as clock:
            self.sleep.side_effect = lambda _: setattr(clock, 'return_value', 14 * 60)
            data, _ = self.collect([[(ID, URL)]])
        self.get.assert_not_called()
        self.assertNotIn('link_checks', data)
        self.assertEqual(self.state['cursor'], '')


class LinkResultsTests(unittest.TestCase):
    def test_link_checks_are_optional_and_bounded(self):
        payload = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(), 'boards': {}}
        workday_results.validate_results(payload, [])
        checks = {f'vanshb03:{i}': {'url': URL, 'status': status} for i, status in enumerate(
            ['removed', 'live', 'unknown'] * 3 + ['live'])}
        workday_results.validate_results({**payload, 'link_checks': checks}, [])
        valid = {'url': URL, 'status': 'removed'}
        for bad in ({**checks, ID: valid}, {'simplify:copy': valid}, {'vanshb03:': valid},
                    {ID: True}, {ID: 'removed'}, {ID: {'status': 'removed'}},
                    {ID: {**valid, 'status': 'missing'}}, {ID: {**valid, 'extra': ''}},
                    {ID: {**valid, 'url': 'https://evil.test/job/A/B'}},
                    {ID: {**valid, 'url': URL.replace('Acme_Careers', 'A' * 4096)}},
                    None, []):
            with self.subTest(checks=bad), self.assertRaises(ValueError):
                workday_results.validate_results({**payload, 'link_checks': bad}, [])

    def test_vansh_only_loads_laptop_results_when_both_switches_are_on(self):
        data = {'fetched_at': datetime.now(timezone.utc).isoformat(), 'boards': {},
                'link_checks': {ID: {'url': URL, 'status': 'removed'}}}
        with patch.object(watcher, 'WORKDAY_RESULTS_LOADER', return_value=data) as load, \
             patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(watcher, 'fetch_vanshb03', return_value=watcher.FeedJobs()):
            config = {**CONFIG, 'workday_source': 'laptop', 'simplify': {'enabled': False},
                      'jobright': {'enabled': False}}
            for disabled in ({'workday_link_checks': False}, {'vanshb03': {'enabled': False}}):
                self.assertEqual(watcher.discover({**config, **disabled}).link_checks, {})
                load.assert_not_called()
            self.assertEqual(watcher.discover(config).link_checks, data['link_checks'])
            load.assert_called_once_with([])

    def test_discovery_retains_checked_links_from_inactive_or_filtered_rows(self):
        corrected_url = URL + '_New'
        board = {'name': 'Acme', 'ats': 'workday', 'tenant': 'acme', 'host': 'wd12', 'site': 'Acme_Careers'}
        data = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(), 'boards': {},
                'link_checks': dict.fromkeys((ID, PEER), {'url': URL, 'status': 'removed'})}
        items = [{'id': 'first', 'active': False, 'url': corrected_url},
                 {'id': 'peer', 'active': True, 'title': 'Full-time engineer', 'url': corrected_url}]
        with patch.object(watcher, 'WORKDAY_RESULTS_LOADER', return_value=data), \
             patch.object(watcher, 'source_items', return_value=items), \
             patch.dict(watcher.SOURCE_HEALTH, {}, clear=True):
            found = watcher.discover({**CONFIG, 'companies': [board], 'simplify': {'enabled': False},
                                      'vanshb03': {'enabled': True}})
        self.assertEqual(found, [])
        self.assertEqual(found.workday_link_feed_jobs, [
            {'id': ID, 'url': corrected_url}, {'id': PEER, 'url': corrected_url},
        ])


class LinkClosureTests(unittest.TestCase):
    def test_workday_link_removal_uses_pipeline_time_without_a_laptop_timestamp(self):
        now = datetime(2026, 12, 30, 21, 0, tzinfo=timezone.utc)
        conn = Mock()
        conn.execute.return_value.fetchone.return_value = (True,)
        db.close_missing_feed_jobs({}, now, workday_link_removals={ID: URL}, conn=conn)
        statement, params = conn.execute.call_args.args
        self.assertIn('update public.jobs', statement)
        self.assertEqual(params['now'], now)
