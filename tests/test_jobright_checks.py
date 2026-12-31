import json
import tempfile
import unittest
from contextlib import redirect_stderr
from datetime import datetime, timezone
from functools import partial
from io import StringIO
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

import psycopg

import watcher
import workday_fetch
import workday_results


ID = 'jobright:ab12'


def page(deleted, *, job_id='ab12', code=200, headers=None):
    body = json.dumps({'jobResult': {'jobId': job_id, 'isDeleted': deleted}})
    return Mock(status_code=code, headers=headers or {},
                text=f'<script id="jobright-helper-job-detail-info" type="application/json" data-next-head="">{body}</script>')


class JobrightProbeTests(unittest.TestCase):
    def test_only_matching_job_json_can_confirm_status(self):
        cases = [(page(True), 'removed'), (page(False), 'live'), (page('true'), 'unknown'),
                 (page(True, job_id='bad'), 'unknown'), (page(True, code=307), 'unknown'),
                 (page(True, code=404), 'unknown'),
                 (page(True, code=303, headers={'Location': '/login?return=/_jr/security/challenge'}), 'unknown'),
                 (page(True, code=303, headers={'Location': '/_jr/security/challenge-preview'}), 'unknown'),
                 (page(True, code=303, headers={'Location': 'https://other.test/_jr/security/challenge'}), 'unknown'),
                 (page(True, code=302, headers={'Location': '/_jr/security/challenge'}), 'unknown'),
                 (Mock(status_code=200, headers={}, text='bad JSON'), 'unknown')]
        for response, status in cases:
            with self.subTest(status=status, response=response), \
                 patch.object(watcher.requests, 'get', return_value=response) as get:
                self.assertEqual(workday_fetch.probe_jobright(ID), (status, None))
                self.assertEqual(get.call_args.args[0], 'https://jobright.ai/jobs/info/ab12')
                self.assertFalse(get.call_args.kwargs['allow_redirects'])

    def test_challenges_stop_before_next_request_and_leave_workday_payload(self):
        for response in (page(True, code=429, headers={'Retry-After': '3600'}),
                         page(True, headers={'cf-mitigated': 'challenge'}),
                         page(True, code=303, headers={'Location': '/_jr/security/challenge?return=%2Fjobs%2Finfo%2Fab12'}),
                         page(True, code=303, headers={'Location': 'https://jobright.ai/_jr/security/challenge'})):
            state = {'retry_at': 0, 'checked': []}
            with self.subTest(response=response), \
                 patch.object(workday_fetch, 'read_jobright_check_candidates_db', return_value=[ID, 'jobright:cd']), \
                 patch.object(watcher.requests, 'get', return_value=response) as get, \
                 patch.object(workday_fetch.time, 'sleep') as sleep:
                cfg = {'companies': [], 'jobright': {'enabled': True}}
                data = workday_fetch.collect(cfg, database_url='unused', jobright_state=state)
                self.assertEqual(data['boards'], {})
                self.assertEqual(data['jobright_checks'], {ID: 'unknown'})
                self.assertNotIn('jobright_checks', workday_fetch.collect(
                    cfg, database_url='unused', jobright_state=state))
                get.assert_called_once()
                sleep.assert_called_once_with(workday_fetch.JOBRIGHT_DELAY)

    def test_repeated_challenges_wait_longer_until_a_whole_batch_gets_through(self):
        ids = [f'jobright:{i:x}' for i in range(5)]
        state = {'blocks': 0, 'retry_at': 0, 'checked': []}
        clock = [1_000_000.0]

        def run(answers):
            with patch.object(workday_fetch, 'read_jobright_check_candidates_db', return_value=ids), \
                 patch.object(workday_fetch, 'probe_jobright', side_effect=answers), \
                 patch.object(workday_fetch.time, 'sleep'), \
                 patch.object(workday_fetch.time, 'time', side_effect=lambda: clock[0]):
                workday_fetch.check_jobright('unused', state)
            wait = state['retry_at'] - clock[0]
            clock[0] = max(clock[0], state['retry_at'])
            return wait

        def blocked():
            return ('unknown', clock[0] + workday_fetch.BACKOFF_INITIAL)

        half_hour = 1800
        self.assertEqual([run([blocked()]) for _ in range(6)],
                         [half_hour, 2 * half_hour, 4 * half_hour, 8 * half_hour, 12 * half_hour, 12 * half_hour])
        # A few answers before the next challenge do not count as recovered.
        self.assertEqual(run([('live', None), blocked()]), 12 * half_hour)
        run([('live', None)] * 5)
        self.assertEqual(state['blocks'], 0)
        self.assertEqual(run([blocked()]), half_hour)
        # Jobright's own wait wins when it is longer.
        self.assertEqual(run([('unknown', clock[0] + 5 * 3600)]), 5 * 3600)

    def test_batches_advance_past_checked_jobs(self):
        ids = [f'jobright:{i:x}' for i in range(10)]
        def candidates(url, checked):
            return [job_id for job_id in ids if job_id not in checked][:8]
        state = {'retry_at': 0, 'checked': []}
        with patch.object(workday_fetch, 'read_jobright_check_candidates_db', side_effect=candidates), \
             patch.object(workday_fetch, 'probe_jobright', return_value=('live', None)), \
             patch.object(workday_fetch.time, 'sleep'):
            self.assertEqual(list(workday_fetch.check_jobright('unused', state)), ids[:8])
            self.assertEqual(list(workday_fetch.check_jobright('unused', state)), ids[8:])
            self.assertEqual(list(workday_fetch.check_jobright('unused', state)), ids[:8])

    def test_unconsumed_removal_is_checked_again(self):
        still_open = [ID, 'jobright:cd']

        def candidates(url, checked, removed=()):
            return [job_id for job_id in still_open if job_id in removed or job_id not in checked]

        state = {'retry_at': 0, 'checked': []}
        with patch.object(workday_fetch, 'read_jobright_check_candidates_db', side_effect=candidates), \
             patch.object(workday_fetch, 'probe_jobright', side_effect=[('removed', None), ('live', None),
                                                                       ('removed', None)]), \
             patch.object(workday_fetch.time, 'sleep'):
            self.assertEqual(workday_fetch.check_jobright('unused', state), {ID: 'removed', 'jobright:cd': 'live'})
            self.assertEqual(state['checked'], ['jobright:cd'])
            self.assertEqual(workday_fetch.check_jobright('unused', state), {ID: 'removed'})

    def test_a_full_batch_of_removals_leaves_half_the_slots_for_rotation(self):
        ids = [f'jobright:{i:x}' for i in range(30)]
        open_ids = ids[:20]

        def candidates(url, checked, removed=()):
            return [job_id for job_id in removed if job_id in open_ids] + [
                job_id for job_id in open_ids if job_id not in checked and job_id not in removed][:40]

        state = {'retry_at': 0, 'checked': []}
        with patch.object(workday_fetch, 'read_jobright_check_candidates_db', side_effect=candidates), \
             patch.object(workday_fetch, 'probe_jobright', return_value=('removed', None)), \
             patch.object(workday_fetch.time, 'sleep'):
            self.assertEqual(set(workday_fetch.check_jobright('unused', state)), set(ids[:20]))
            open_ids = ids
            self.assertEqual(set(workday_fetch.check_jobright('unused', state)), set(ids[:10] + ids[20:]))

    def test_waiting_jobright_removal_does_not_block_the_next_pass(self):
        peer = 'jobright:cd'
        open_ids = [ID, peer]

        def candidates(url, checked, removed=()):
            return [job_id for job_id in removed if job_id in open_ids] + [
                job_id for job_id in open_ids if job_id not in checked and job_id not in removed]

        state = {'retry_at': 0, 'checked': []}
        with patch.object(workday_fetch, 'read_jobright_check_candidates_db', side_effect=candidates), \
             patch.object(workday_fetch, 'probe_jobright',
                          side_effect=lambda job_id: ('removed' if job_id == ID else 'unknown', None)), \
             patch.object(workday_fetch.time, 'sleep'):
            runs = [workday_fetch.check_jobright('unused', state) for _ in range(3)]
        self.assertEqual(runs, [{ID: 'removed', peer: 'unknown'}, {ID: 'removed'},
                                {ID: 'removed', peer: 'unknown'}])

    def test_twenty_checks_run_and_the_rest_wait_for_the_next_run(self):
        ids = [f'jobright:{i:x}' for i in range(21)]
        cfg = {'companies': [], 'jobright': {'enabled': True}}
        state = {'retry_at': 0, 'checked': []}
        with patch.object(workday_results, '_connect') as connect, \
             patch.object(workday_fetch, 'probe_jobright', return_value=('live', None)), \
             patch.object(workday_fetch.time, 'sleep'):
            def execute(sql, params):  # behaves like the view query: skip checked IDs, then LIMIT
                checked, limit = params
                return Mock(fetchall=lambda: [(i,) for i in ids if i not in checked][:limit])
            connect.return_value.__enter__.return_value.execute.side_effect = execute
            runs = [list(workday_fetch.collect(cfg, database_url='unused', jobright_state=state)['jobright_checks'])
                    for _ in range(2)]
        self.assertEqual(runs, [ids[:20], ids[20:]])

    def test_candidate_db_errors_still_allow_workday_publish(self):
        cfg = {'companies': [{'name': 'Example', 'ats': 'workday', 'tenant': 'example',
                              'site': 'Careers', 'host': 'wd5'}],
               'jobright': {'enabled': True}}
        config_path = Mock()
        config_path.read_text.return_value = json.dumps(cfg)
        board = 'example/Careers/wd5'
        result = {'ok': True, 'error': None, 'jobs': [], 'truncated': False}
        for error in (psycopg.errors.UndefinedTable, psycopg.errors.InsufficientPrivilege,
                      psycopg.errors.QueryCanceled, psycopg.errors.InvalidTextRepresentation,
                      psycopg.OperationalError):
            conn = MagicMock()
            conn.__enter__.return_value = conn
            conn.execute.side_effect = error
            with self.subTest(error=error):
                with patch.dict('os.environ', {'WORKDAY_DATABASE_URL': 'unused'}), \
                     patch.object(watcher, 'CONFIG_PATH', config_path), \
                     patch.object(workday_fetch, 'load_backoff', side_effect=lambda path: {'blocks': 0, 'retry_at': 0}), \
                     patch.object(workday_fetch, '_fetch_board', return_value=(board, result, {})), \
                     patch.object(workday_results, '_connect', return_value=conn), \
                     patch.object(workday_fetch, 'write_results_db') as write, \
                     patch.object(watcher.requests, 'get') as get, patch('builtins.print') as log:
                    self.assertEqual(workday_fetch.main(['--db', '--workers', '1']), 0)
                write.assert_called_once()
                data = write.call_args.args[1]
                self.assertEqual(data['boards'], {board: result})
                self.assertNotIn('jobright_checks', data)
                self.assertTrue(any('unknown' in call.args[0] for call in log.call_args_list))
                get.assert_not_called()

    def test_deadline_is_shared_with_workday_and_results_are_published(self):
        config_path = Mock()
        config_path.read_text.return_value = json.dumps({'companies': [], 'jobright': {'enabled': True}})
        for after_workday in (14 * 60, 14 * 60 - 4):
            elapsed = 0
            state = {'retry_at': 0, 'checked': []}
            expected = [ID] if after_workday < 14 * 60 else []

            def check_missing(*args, **kwargs):
                nonlocal elapsed
                elapsed = after_workday
                return 0

            def sleep(seconds):
                nonlocal elapsed
                elapsed += seconds

            with self.subTest(after_workday=after_workday), \
                 patch.dict('os.environ', {'WORKDAY_DATABASE_URL': 'unused'}), \
                 patch.object(watcher, 'CONFIG_PATH', config_path), \
                 patch.object(workday_fetch, 'load_backoff', return_value={'blocks': 0, 'retry_at': 0}), \
                 patch.object(workday_fetch, 'load_jobright_state', return_value=state), \
                 patch.object(workday_fetch, 'check_missing', side_effect=check_missing), \
                 patch.object(workday_fetch, 'read_jobright_check_candidates_db', return_value=[ID, 'jobright:cd']), \
                 patch.object(workday_fetch, 'probe_jobright', return_value=('live', None)) as probe, \
                 patch.object(workday_fetch, 'write_results_db') as write, \
                 patch.object(workday_fetch, 'atomic_write'), \
                 patch.object(workday_fetch.time, 'monotonic', side_effect=lambda: 200 + elapsed), \
                 patch.object(workday_fetch.time, 'sleep', side_effect=sleep):
                self.assertEqual(workday_fetch.main(['--db']), 0)
                self.assertEqual([call.args[0] for call in probe.call_args_list], expected)
                self.assertEqual(state['checked'], expected)
                write.assert_called_once()
                self.assertEqual(write.call_args.args[1].get('jobright_checks', {}),
                                 {job_id: 'live' for job_id in expected})


class JobrightPayloadTests(unittest.TestCase):
    def test_fetched_at_requires_a_utc_iso_datetime(self):
        payload = {'schema': 1, 'boards': {}}
        for value in ('2026-12-18T00:30:00Z', '2026-12-18T00:30:00+00:00'):
            self.assertEqual(workday_results.validate_results({**payload, 'fetched_at': value}, []),
                             datetime(2026, 12, 18, 0, 30, tzinfo=timezone.utc))
        for value in ('2026-12-18X00:30:00+00:00', '2026-12-18T00:30:00',
                      '2026-12-18T00:30:00+01:00', '2026-02-30T00:30:00Z'):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, 'Invalid timestamp'):
                workday_results.validate_results({**payload, 'fetched_at': value}, [])

    def test_legacy_and_jobright_envelopes_are_valid(self):
        payload = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(), 'boards': {}}
        workday_results.validate_results(payload, [])
        workday_results.validate_results({**payload, 'jobright_checks': {
            ID: 'removed', 'jobright:cd': 'live', 'jobright:ef': 'unknown',
        }}, [])

    def test_malformed_jobright_payloads_are_rejected(self):
        payload = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(), 'boards': {}}
        for checks in ([], None, {'jobright:': 'removed'}, {'jobright:ABC': 'removed'},
                       {'jobright:cd/': 'removed'}, {'other:cd': 'removed'}, {1: 'removed'},
                       {ID: True}, {ID: 'missing'}, {f'jobright:{i:x}': 'live' for i in range(workday_results.MAX_JOBRIGHT_CHECKS + 1)}):
            with self.subTest(checks=checks), self.assertRaisesRegex(ValueError, 'Jobright'):
                workday_results.validate_results({**payload, 'jobright_checks': checks}, [])
        with self.assertRaises(ValueError):
            workday_results.validate_results({**payload, 'jobright_check': {}}, [])


class JobrightStateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.state = root / '.jobright_checks.json'
        self.backoff = root / '.workday_backoff.json'
        cfg = {'companies': [{'name': 'Example', 'ats': 'workday', 'tenant': 'example',
                              'site': 'Careers', 'host': 'wd5'}], 'jobright': {'enabled': True}}
        config_path = root / 'config.json'
        config_path.write_text(json.dumps(cfg))
        self.board = 'example/Careers/wd5'
        self.result = {'ok': True, 'error': None, 'jobs': [], 'truncated': False}
        self.enterContext(patch.dict('os.environ', {'WORKDAY_DATABASE_URL': 'unused'}))
        self.enterContext(patch.object(watcher, 'CONFIG_PATH', config_path))
        self.enterContext(patch.object(workday_fetch, 'CHECK_PATH', root / '.workday_checks.json'))
        self.enterContext(patch.object(workday_fetch, 'JOBRIGHT_CHECK_PATH', self.state))
        self.enterContext(patch.object(workday_fetch, 'collect',
                                       partial(workday_fetch.collect, backoff_path=self.backoff)))
        self.fetch = self.enterContext(patch.object(workday_fetch, '_fetch_board',
                                                   return_value=(self.board, self.result, {})))
        self.enterContext(patch.object(workday_fetch, 'check_missing', return_value=0))
        self.check = self.enterContext(patch.object(workday_fetch, 'check_jobright', return_value={}))
        self.write = self.enterContext(patch.object(workday_fetch, 'write_results_db'))

    def assert_workday_publishes_without_jobright(self):
        self.fetch.reset_mock()
        self.write.reset_mock()
        with redirect_stderr(StringIO()) as stderr:
            self.assertEqual(workday_fetch.main(['--db', '--workers', '1']), 0)
        self.fetch.assert_called_once()
        self.write.assert_called_once()
        self.check.assert_not_called()
        data = self.write.call_args.args[1]
        self.assertEqual(data['boards'], {self.board: self.result})
        self.assertNotIn('jobright_checks', data)
        warning, = stderr.getvalue().splitlines()
        self.assertIn('.jobright_checks.json', warning)

    def test_bad_jobright_state_warns_and_preserves_the_file(self):
        for raw in (b'{', b'\xff', b'[]', b'{"blocks": 0, "retry_at": "soon"}',
                    b'{"blocks": 0, "retry_at": 0, "checked": "jobright:ab12"}',
                    b'{"blocks": 0, "retry_at": 0, "checked": [42]}'):
            with self.subTest(raw=raw):
                self.state.write_bytes(raw)
                self.assert_workday_publishes_without_jobright()
                self.assertEqual(self.state.read_bytes(), raw)

    def test_unreadable_jobright_state_warns_and_keeps_the_path(self):
        self.state.mkdir()  # Reading a directory fails even for users with elevated permissions.
        self.assert_workday_publishes_without_jobright()
        self.assertTrue(self.state.is_dir())

    def test_missing_jobright_state_still_allows_checks(self):
        self.assertEqual(workday_fetch.main(['--db', '--workers', '1']), 0)
        self.check.assert_called_once()
        self.write.assert_called_once()

    def test_malformed_workday_backoff_still_fails_closed(self):
        self.backoff.write_text('{')
        with self.assertRaises(ValueError):
            workday_fetch.main(['--db', '--workers', '1'])
        self.fetch.assert_not_called()
        self.check.assert_not_called()
        self.write.assert_not_called()
