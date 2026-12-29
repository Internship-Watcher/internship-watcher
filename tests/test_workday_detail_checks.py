"""Capped-board regressions: a missing listing is not evidence of removal."""
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timezone
from functools import partial
from io import StringIO
from pathlib import Path
from typing import Any
from unittest.mock import Mock, patch

import psycopg

import pipeline
import watcher
import workday_fetch
import workday_results

BOARD = 'nvidia/NVIDIAExternalCareerSite/wd5'
JOB_ID = f'workday:{BOARD}:/job/US-CA/Intern_JR1'
CFG = {'workday_source': 'laptop', 'companies': [
    {'name': 'NVIDIA', 'ats': 'workday', 'tenant': 'nvidia',
     'site': 'NVIDIAExternalCareerSite', 'host': 'wd5', 'max_pages': 1}],
    'simplify': {'enabled': False}, 'vanshb03': {'enabled': False},
    'jobright': {'enabled': False}}


def response(code, body, **headers):
    return Mock(status_code=code, headers={'Content-Type': 'application/json', **headers},
                json=lambda: body)


class DetailClosureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.environ.get('PANE_SCRATCH_DIR'))
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        watcher.SOURCE_HEALTH.clear()
        self.addCleanup(watcher.SOURCE_HEALTH.clear)
        self.addCleanup(setattr, watcher, 'WORKDAY_RESULTS_LOADER', None)

    def collect(self, detail):
        listing = response(200, {'total': 21, 'jobPostings': [
            {'externalPath': f'/job/US-CA/Intern_{i}', 'title': 'Intern',
             'locationsText': 'USA'} for i in range(20)]})
        with patch.object(watcher.requests, 'post', return_value=listing), \
             patch.object(watcher.requests, 'get', side_effect=detail if isinstance(detail, Exception) else None,
                          return_value=detail) as get, \
             patch.object(workday_fetch, 'read_check_candidates_db', create=True,
                          return_value=[(BOARD, JOB_ID)]), \
             patch.object(workday_fetch.time, 'sleep'):
            data = workday_fetch.collect(CFG, database_url='unused',
                backoff_path=self.root / 'backoff.json', check_path=self.root / 'checks.json')
        self.assertEqual(get.call_count, 1)
        self.assertEqual(get.call_args.args[0],
            'https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/job/US-CA/Intern_JR1')
        self.assertFalse(get.call_args.kwargs['allow_redirects'])
        workday_results.validate_results(data, [BOARD])
        return data

    def run_pipeline(self, data):
        open_ids = {JOB_ID}
        def close_confirmed(ids, seen, now, checked_at):
            self.assertIsInstance(checked_at, datetime)
            self.assertEqual(checked_at.tzinfo, timezone.utc)
            open_ids.difference_update(set(ids) - set(seen))
        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(CFG)), \
             patch.object(pipeline.state_db, 'load_health', return_value={}), \
             patch.object(pipeline.state_db, 'save_health'), \
             patch.object(pipeline.db, 'sync_default_top_companies'), \
             patch.object(pipeline.db, 'connect'), \
             patch.object(pipeline.db, 'refresh_feed_snapshot'), \
             patch.object(pipeline.db, 'upsert_jobs', return_value=set()), \
             patch.object(pipeline.db, 'close_missing_jobs') as close, \
             patch.object(pipeline.db, 'close_confirmed_workday_jobs', create=True, side_effect=close_confirmed), \
             patch.object(workday_results, 'read_results_db',
                          side_effect=lambda url, boards: workday_results.check_fresh(data, boards)), \
             patch.dict(os.environ, {'DATABASE_URL': 'unused'}), \
             patch.object(watcher.requests, 'get') as get:
            self.assertEqual(pipeline.main(), 0)
        self.assertNotIn(f'workday:{BOARD}', close.call_args.args[0])
        get.assert_not_called()  # only the laptop may probe details
        return open_ids

    def test_removed_job_on_capped_board_gets_closed(self):
        for code, body in ((403, {'errorCode': 'S22', 'httpStatus': 403, 'message': 'permission denied'}),
                           (404, {'errorCode': 'S21', 'httpStatus': 404, 'message': 'not found'})):
            with self.subTest(code=code):
                data = self.collect(response(code, body))
                self.assertEqual(data['boards'][BOARD]['checks'][JOB_ID], 'removed')
                self.assertNotIn(JOB_ID, self.run_pipeline(data))

    def test_http_404_code_requires_json_and_matching_status(self):
        body = {'errorCode': 'HTTP_404', 'httpStatus': 404, 'message': ''}
        for reply, expected in (
                (response(404, body), 'removed'),
                (response(404, {**body, 'httpStatus': 403}), 'unknown'),
                (response(404, {**body, 'httpStatus': '404'}), 'unknown'),
                (response(404, body, **{'Content-Type': 'text/html'}), 'unknown'),
                (response(429, body), 'unknown')):
            with self.subTest(reply=reply), patch.object(watcher.requests, 'get', return_value=reply):
                self.assertEqual(workday_fetch.probe_job(BOARD, JOB_ID)[0], expected)

    def test_live_job_past_cap_is_not_closed(self):
        data = self.collect(response(200, {'jobPostingInfo': {'id': 'public-id', 'title': 'Intern'}}))
        self.assertEqual(data['boards'][BOARD]['checks'][JOB_ID], 'live')
        self.assertIn(JOB_ID, self.run_pipeline(data))

    def test_429_or_error_never_closes(self):
        cases = [response(429, {}, **{'Retry-After': '3600'}),
                 response(503, {}), watcher.requests.Timeout(),
                 response(403, {}, Server='cloudflare', **{'Content-Type': 'text/html'}),
                 response(403, {'message': 'access denied'}),
                 response(200, {}), response(404, {}, **{'Content-Type': 'text/html'})]
        for detail in cases:
            with self.subTest(detail=detail):
                (self.root / 'backoff.json').unlink(missing_ok=True)
                data = self.collect(detail)
                self.assertEqual(data['boards'][BOARD]['checks'][JOB_ID], 'unknown')
                self.assertIn(JOB_ID, self.run_pipeline(data))

    def test_seen_job_wins_over_removed_check(self):
        data = self.collect(response(403, {'errorCode': 'S22', 'httpStatus': 403}))
        data['boards'][BOARD]['jobs'].append({
            'id': JOB_ID, 'title': 'Intern', 'location': 'USA', 'posted_date': None,
            'url': 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/US-CA/Intern_JR1'})
        self.assertIn(JOB_ID, self.run_pipeline(data))

    def test_stale_or_malformed_check_results_never_close(self):
        from datetime import timedelta
        for change in ('stale', 'wrong-board', 'failed-board', 'uncapped-board', 'unknown-status'):
            data = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(),
                    'boards': {BOARD: {'ok': True, 'error': None, 'jobs': [],
                                      'truncated': True, 'checks': {JOB_ID: 'removed'}}}}
            result = data['boards'][BOARD]
            if change == 'stale':
                data['fetched_at'] = (datetime.now(timezone.utc) - timedelta(hours=3)).isoformat()
            elif change == 'wrong-board':
                result['checks'] = {JOB_ID.replace('nvidia/', 'other/'): 'removed'}
            elif change == 'failed-board':
                result.update(ok=False, error='failed')
            elif change == 'uncapped-board':
                result['truncated'] = False
            else:
                result['checks'][JOB_ID] = 'closed'
            with self.subTest(change=change):
                self.assertIn(JOB_ID, self.run_pipeline(data))

    def test_rejects_oversized_checks_and_hostile_ids(self):
        data = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(),
                'boards': {BOARD: {'ok': True, 'error': None, 'jobs': [], 'truncated': True}}}
        data['boards'][BOARD]['checks'] = {f'{JOB_ID}{i}': 'removed' for i in range(51)}
        with self.assertRaises(ValueError):
            workday_results.validate_results(data, [BOARD])
        for path in ('https://evil.test', '/job/A/../B', '/job/A/%2e%2e/B',
                     '/job/A/%252e%252e', '/job/A/B?redirect=evil', '/job/A/B\n',
                     '/job/A/%2fB', '/job/A/B\\C'):
            data['boards'][BOARD]['checks'] = {f'workday:{BOARD}:{path}': 'removed'}
            with self.subTest(path=path), self.assertRaises(ValueError):
                workday_results.validate_results(data, [BOARD])


class PublishedCheckTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=os.environ.get('PANE_SCRATCH_DIR'))
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.cursor = root / 'workday.json'
        self.jobright_cursor = root / 'jobright.json'
        cfg = {**CFG, 'jobright': {'enabled': True}}
        config = root / 'config.json'
        config.write_text(json.dumps(cfg))
        self.enterContext(patch.dict(os.environ, {'WORKDAY_DATABASE_URL': 'unused'}))
        self.enterContext(patch.object(watcher, 'CONFIG_PATH', config))
        self.enterContext(patch.object(workday_fetch, 'CHECK_PATH', self.cursor))
        self.enterContext(patch.object(workday_fetch, 'JOBRIGHT_CHECK_PATH', self.jobright_cursor))
        self.enterContext(patch.object(workday_fetch, 'collect', partial(
            workday_fetch.collect, check_path=self.cursor, backoff_path=root / 'backoff.json')))
        self.enterContext(patch.object(workday_fetch.time, 'sleep'))
        self.post = self.enterContext(patch.object(watcher.requests, 'post', return_value=self.page()))
        self.workday = self.enterContext(patch.object(workday_fetch, 'read_check_candidates_db', return_value=[]))
        self.jobright = self.enterContext(patch.object(workday_fetch, 'read_jobright_check_candidates_db',
                                                       return_value=None))
        self.probe_workday = self.enterContext(patch.object(workday_fetch, 'probe_job', return_value=('removed', None)))
        self.probe_jobright = self.enterContext(patch.object(
            workday_fetch, 'probe_jobright', return_value=('removed', None)))
        self.write = self.enterContext(patch.object(workday_fetch, 'write_results_db'))
        self.clock = self.enterContext(patch.object(workday_fetch, 'datetime'))
        self.clock.now.return_value = datetime(2026, 12, 29, tzinfo=timezone.utc)

    @staticmethod
    def page(*paths):
        return response(200, {'total': len(paths), 'jobPostings': [
            {'externalPath': path, 'title': 'Intern', 'locationsText': 'USA'} for path in paths]})

    def scan(self, minutes):
        from datetime import timedelta
        self.clock.now.return_value = datetime(2026, 12, 29, tzinfo=timezone.utc) + timedelta(minutes=minutes)
        self.assertEqual(workday_fetch.main(['--db']), 0)
        return self.write.call_args.args[1]

    def test_unprobed_verdicts_are_never_republished(self):
        for index, status in enumerate(('removed', 'live')):
            with self.subTest(status=status):
                self.workday.return_value = [(BOARD, JOB_ID)]
                self.jobright.return_value = ['jobright:ab']
                self.probe_workday.return_value = self.probe_jobright.return_value = (status, None)
                first = self.scan(index * 60)
                self.assertEqual(first['boards'][BOARD]['checks'], {JOB_ID: status})
                self.assertEqual(first['jobright_checks'], {'jobright:ab': status})
                self.workday.return_value = []
                self.jobright.return_value = None
                later = self.scan(index * 60 + 30)
                self.assertFalse(later['boards'][BOARD].get('checks'))
                self.assertNotIn('jobright_checks', later)

    def test_removed_workday_ids_are_rechecked_without_advancing_rotation(self):
        other = JOB_ID + '2'
        self.cursor.write_text(json.dumps({'cursor': ''}))
        self.workday.return_value = [(BOARD, JOB_ID), (BOARD, other)]
        self.probe_workday.side_effect = [('removed', None), ('live', None), ('live', None)]
        self.scan(0)
        self.assertEqual(json.loads(self.cursor.read_text()), {'cursor': other, 'removed': [JOB_ID]})
        self.workday.return_value = [(BOARD, JOB_ID)]
        second = self.scan(30)
        self.assertEqual(self.workday.call_args.args, ('unused', [BOARD], set(), other, [JOB_ID]))
        self.assertEqual(second['boards'][BOARD]['checks'], {JOB_ID: 'live'})
        self.assertEqual(json.loads(self.cursor.read_text()), {'cursor': other, 'removed': []})

    def test_upload_failure_does_not_commit_rotation(self):
        self.workday.return_value = [(BOARD, JOB_ID)]
        self.jobright.return_value = ['jobright:ab']
        self.probe_jobright.return_value = ('live', None)
        self.write.side_effect = ValueError('publication failed')
        with self.assertRaisesRegex(ValueError, 'publication failed'):
            self.scan(0)
        self.assertFalse(self.cursor.exists())
        self.assertFalse(self.jobright_cursor.exists())
        self.write.side_effect = None
        self.scan(30)
        self.assertEqual(json.loads(self.cursor.read_text())['cursor'], JOB_ID)
        self.assertEqual(json.loads(self.jobright_cursor.read_text())['checked'], ['jobright:ab'])

    def test_checks_stay_within_legacy_reader_rules(self):
        from urllib.parse import urlsplit

        def ids(start):
            return [(BOARD, JOB_ID + str(i)) for i in range(start, start + 50)]

        self.workday.return_value = ids(0)
        self.jobright.return_value = [f'jobright:{i:x}' for i in range(40)]
        self.scan(0)
        self.workday.return_value = ids(50)
        self.jobright.return_value = [f'jobright:{i:x}' for i in range(40, 80)]
        self.probe_workday.return_value = self.probe_jobright.return_value = ('live', None)
        self.post.return_value = response(200, {'total': 2, 'jobPostings': [
            {'externalPath': '/job/A/B', 'title': 'Intern ' + 'x' * 500, 'locationsText': 'USA'},
        ]})
        payload = self.scan(30)
        # The f0951193 reader accepts schema 1 with these fields and budgets.
        self.assertEqual(set(payload), {'schema', 'fetched_at', 'boards', 'jobright_checks'})
        self.assertEqual(payload['schema'], 1)
        checks = payload['jobright_checks']
        self.assertEqual(len(checks), 40)
        self.assertEqual(set(checks.values()), {'live'})
        for job_id, status in checks.items():
            self.assertRegex(job_id, r'^jobright:[0-9a-f]+$')
            self.assertIn(status, ('removed', 'live', 'unknown'))
        self.assertEqual(sum(len(result.get('checks', {})) for result in payload['boards'].values()), 50)
        self.assertEqual(set(payload['boards'][BOARD]['checks'].values()), {'live'})
        for board, result in payload['boards'].items():
            self.assertLessEqual(set(result), {'ok', 'error', 'jobs', 'truncated', 'total', 'checks'})
            self.assertTrue(result['ok'] and result['truncated'])
            for job_id, status in result['checks'].items():
                self.assertTrue(job_id.startswith(f'workday:{board}:/job/'))
                self.assertIn(status, ('removed', 'live', 'unknown'))
            for job in result['jobs']:
                self.assertLessEqual(len(job['title']), 500)
                self.assertLessEqual(len(job['location']), 500)
                self.assertEqual(urlsplit(job['url']).hostname, 'nvidia.wd5.myworkdayjobs.com')
        self.assertLessEqual(len(json.dumps(payload)), 5 * 1024 * 1024)
        self.assertEqual(payload['fetched_at'], '2026-12-29T00:30:00+00:00')

    def test_failed_board_keeps_removals_for_recheck_and_state_write_failure_is_nonfatal(self):
        self.workday.return_value = [(BOARD, JOB_ID)]
        self.scan(0)
        self.post.return_value = response(503, {})
        failed = self.scan(30)['boards'][BOARD]
        self.assertFalse(failed['ok'])
        self.assertFalse(failed.get('checks'))
        self.assertEqual(json.loads(self.cursor.read_text())['removed'], [JOB_ID])
        self.post.return_value = self.page()
        self.jobright.return_value = ['jobright:aa']
        self.probe_jobright.return_value = ('live', None)
        with patch.object(workday_fetch, 'atomic_write', side_effect=OSError), redirect_stderr(StringIO()) as output:
            recovered = self.scan(60)
        self.assertEqual(self.workday.call_args.args[-1], [JOB_ID])
        self.assertEqual(recovered['boards'][BOARD]['checks'], {JOB_ID: 'removed'})
        self.assertIn('after publishing', output.getvalue())

    def test_successful_checks_keep_removals_from_a_failed_board(self):
        other_board = 'example/Careers/wd5'
        other_company = {'name': 'Example', 'ats': 'workday', 'tenant': 'example',
                         'site': 'Careers', 'host': 'wd5'}
        other_id = f'workday:{other_board}:/job/USA/Intern_JR2'
        self.cursor.write_text(json.dumps({'cursor': JOB_ID, 'removed': [JOB_ID]}))
        self.workday.return_value = [(other_board, other_id)]
        self.probe_workday.return_value = ('live', None)

        def fetch(company, *args):
            if company['tenant'] == 'nvidia':
                return BOARD, {'ok': False, 'error': 'HTTP 503', 'jobs': []}, {}
            return other_board, {'ok': True, 'error': None, 'jobs': [], 'truncated': True}, {}

        with patch.object(workday_fetch, '_fetch_board', side_effect=fetch):
            pending = {}
            data = workday_fetch.collect({**CFG, 'companies': CFG['companies'] + [other_company]},
                database_url='unused', check_path=self.cursor, published_workday_state=pending,
                backoff_path=self.cursor.with_name('backoff.json'))
        self.assertEqual(data['boards'][other_board]['checks'], {other_id: 'live'})
        self.assertEqual(pending['removed'], [JOB_ID])

    def test_workday_removal_queue_drops_oldest_at_200(self):
        removed = [f'{JOB_ID}{i:03}' for i in range(200)]
        new_id = JOB_ID + 'new'
        self.cursor.write_text(json.dumps({'cursor': JOB_ID, 'removed': removed}))
        self.workday.return_value = [(BOARD, job_id) for job_id in removed] + [(BOARD, new_id)]
        payload = self.scan(0)
        self.assertEqual(payload['boards'][BOARD].get('checks', {}).get(new_id), 'removed')
        self.assertEqual(json.loads(self.cursor.read_text())['removed'], removed[50:] + removed[:49] + [new_id])

    def test_closed_workday_candidate_is_removed_from_the_queue(self):
        self.cursor.write_text(json.dumps({'cursor': JOB_ID, 'removed': [JOB_ID]}))
        self.scan(0)
        self.assertEqual(json.loads(self.cursor.read_text())['removed'], [])


class DetailBudgetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.environ.get('PANE_SCRATCH_DIR'))
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'checks.json'

    @staticmethod
    def boards():
        return {BOARD: {'ok': True, 'truncated': True, 'jobs': []}}

    def test_candidate_read_error_preserves_board_results(self):
        result = {'ok': True, 'error': None, 'jobs': [], 'truncated': True}
        with patch.object(workday_fetch, '_fetch_board', return_value=(BOARD, result, {})), \
             patch.object(workday_fetch, 'read_check_candidates_db', side_effect=psycopg.OperationalError), \
             patch.object(workday_fetch, 'probe_job') as probe:
            data = workday_fetch.collect(CFG, database_url='unused', check_path=self.path,
                                         backoff_path=self.path.with_name('backoff.json'))
        self.assertEqual(data['boards'][BOARD], result)
        self.assertNotIn('checks', data['boards'][BOARD])
        probe.assert_not_called()

    def test_deadline_during_pacing_leaves_unprobed_jobs_after_the_cursor(self):
        elapsed = 0
        candidates = [(BOARD, JOB_ID), (BOARD, JOB_ID + '2')]

        result = {'ok': True, 'error': None, 'jobs': [], 'truncated': True}
        state = {}

        def read_candidates(*args):
            nonlocal elapsed
            elapsed = 14 * 60 - 2
            return candidates

        def sleep(seconds):
            nonlocal elapsed
            elapsed += seconds

        with patch.object(workday_fetch, '_fetch_board', return_value=(BOARD, result, {})), \
             patch.object(workday_fetch, 'read_check_candidates_db', side_effect=read_candidates), \
             patch.object(workday_fetch, 'probe_job', return_value=('live', None)) as probe, \
             patch.object(workday_fetch.time, 'monotonic', side_effect=lambda: 200 + elapsed), \
             patch.object(workday_fetch.time, 'sleep', side_effect=sleep):
            data = workday_fetch.collect(CFG, database_url='unused', check_path=self.path,
                                         backoff_path=self.path.with_name('backoff.json'),
                                         published_workday_state=state)
        probe.assert_called_once_with(BOARD, JOB_ID)
        self.assertEqual(data['boards'][BOARD]['checks'], {JOB_ID: 'live'})
        self.assertEqual(state['cursor'], JOB_ID)
        self.assertFalse(self.path.exists())

    def test_invalid_stored_candidate_warns_and_other_checks_still_publish(self):
        invalid = f'workday:{BOARD}:/job/123'
        state = {}
        result = {'ok': True, 'error': None, 'jobs': [], 'truncated': True}
        with patch.object(workday_fetch, '_fetch_board', return_value=(BOARD, result, {})), \
             patch.object(workday_results, '_connect') as connect, \
             patch.object(watcher.requests, 'get', return_value=response(404, {
                 'errorCode': 'S21', 'httpStatus': 404})) as get, \
             patch.object(workday_fetch.time, 'sleep'), redirect_stderr(StringIO()) as stderr:
            connect.return_value.__enter__.return_value.execute.return_value.fetchall.return_value = [
                (BOARD, invalid), (BOARD, JOB_ID)]
            data = workday_fetch.collect(CFG, database_url='unused', check_path=self.path,
                                         backoff_path=self.path.with_name('backoff.json'),
                                         published_workday_state=state)
        self.assertEqual(data['boards'][BOARD]['checks'], {JOB_ID: 'removed'})
        get.assert_called_once()
        warning, = stderr.getvalue().splitlines()
        self.assertIn('invalid Workday detail candidate', warning)
        self.assertEqual(state['cursor'], JOB_ID)
        self.assertFalse(self.path.exists())

    def test_bad_cursor_warns_without_probing_or_preventing_publish(self):
        config_path = self.path.with_name('config.json')
        config_path.write_text(json.dumps(CFG))
        result = {'ok': True, 'error': None, 'jobs': [], 'truncated': True}
        for raw in (b'{', b'\xff', b'[]', b'{}', b'{"cursor": 123}', b'{"cursor": "broken"}',
                    json.dumps({'cursor': JOB_ID + '\ud800'}).encode(), None):
            with self.subTest(raw=raw):
                cursor_path = self.path.with_name('.workday_checks.json')
                if raw is None:
                    cursor_path = cursor_path.parent / 'unreadable' / cursor_path.name
                    cursor_path.parent.mkdir()
                    cursor_path.mkdir()
                else:
                    cursor_path.write_bytes(raw)
                collect = partial(workday_fetch.collect, check_path=cursor_path,
                                  backoff_path=self.path.with_name('.workday_backoff.json'))
                with patch.dict(os.environ, {'WORKDAY_DATABASE_URL': 'unused'}), \
                     patch.object(watcher, 'CONFIG_PATH', config_path), \
                     patch.object(workday_fetch, 'collect', collect), \
                     patch.object(workday_fetch, '_fetch_board', return_value=(BOARD, result, {})) as fetch, \
                     patch.object(workday_fetch, 'read_check_candidates_db', return_value=[]) as read, \
                     patch.object(workday_fetch, 'probe_job') as probe, \
                     patch.object(workday_fetch, 'write_results_db') as write, redirect_stderr(StringIO()) as stderr:
                    self.assertEqual(workday_fetch.main(['--db', '--workers', '1']), 0)
                fetch.assert_called_once()
                read.assert_not_called()
                probe.assert_not_called()
                write.assert_called_once()
                self.assertEqual(write.call_args.args[1]['boards'], {BOARD: result})
                warning, = stderr.getvalue().splitlines()
                self.assertIn(cursor_path.name, warning)
                if raw is None:
                    self.assertTrue(cursor_path.is_dir())
                else:
                    self.assertEqual(cursor_path.read_bytes(), raw)

    def test_serial_budget_and_pending_cursor(self):
        import threading
        candidates = [(BOARD, f'{JOB_ID}{i:03}') for i in range(60)]
        with patch.object(workday_fetch, 'read_check_candidates_db', return_value=candidates) as read, \
             patch.object(workday_fetch, 'probe_job', return_value=('live', None)) as probe, \
             patch.object(workday_fetch.time, 'sleep') as sleep:
            boards = self.boards()
            state = {'cursor': ''}
            workday_fetch.check_missing(boards, 'unused', state, threading.Event())
            self.assertEqual(probe.call_count, 50)
            self.assertEqual(len(boards[BOARD]['checks']), 50)
            self.assertEqual(sleep.call_count, 50)
            self.assertTrue(all(call.args == (1,) for call in sleep.call_args_list))
            self.assertEqual(state['cursor'], candidates[49][1])
            workday_fetch.check_missing(self.boards(), 'unused', state, threading.Event())
            self.assertEqual(read.call_args.args[3], candidates[49][1])
            self.assertFalse(self.path.exists())

    def test_fifty_workday_removals_leave_half_the_slots_for_rotation(self):
        import threading
        removed = [f'{JOB_ID}{i:03}' for i in range(50)]
        fresh = [f'{JOB_ID}new{i:03}' for i in range(25)]
        boards = self.boards()
        state = {'cursor': '', 'removed': removed}
        with patch.object(workday_results, '_connect') as connect, \
             patch.object(workday_fetch, 'probe_job', return_value=('removed', None)), \
             patch.object(workday_fetch.time, 'sleep'):
            def execute(sql, params):
                limit = params[-1]
                return Mock(fetchall=lambda: [(BOARD, job_id) for job_id in (removed + fresh)[:limit]])
            connect.return_value.__enter__.return_value.execute.side_effect = execute
            workday_fetch.check_missing(boards, 'unused', state, threading.Event())
        self.assertEqual(set(boards[BOARD]['checks']), set(removed[:25] + fresh))
        self.assertEqual(state['cursor'], fresh[-1])

    def test_block_stops_probes_and_dry_run_does_not_write(self):
        import threading
        blocked = threading.Event()
        with patch.object(workday_fetch, 'read_check_candidates_db', return_value=[
                (BOARD, JOB_ID), (BOARD, JOB_ID + '2')]), \
             patch.object(workday_fetch, 'probe_job', return_value=('unknown', 9999)) as probe, \
             patch.object(workday_fetch.time, 'sleep'):
            boards = self.boards()
            self.assertEqual(workday_fetch.check_missing(boards, 'unused', {'cursor': ''}, blocked), 9999)
        probe.assert_called_once()
        self.assertTrue(blocked.is_set())
        self.assertEqual(boards[BOARD]['checks'], {JOB_ID: 'unknown'})
        self.assertFalse(self.path.exists())

    def test_no_checks_for_uncapped_failed_or_blocked_boards(self):
        import threading
        for result, blocked_value in (({'ok': True, 'truncated': False}, False),
                                       ({'ok': False, 'truncated': True}, False),
                                       ({'ok': True, 'truncated': True}, True)):
            event = threading.Event()
            if blocked_value:
                event.set()
            with patch.object(workday_fetch, 'read_check_candidates_db') as read:
                workday_fetch.check_missing({BOARD: {**result, 'jobs': []}}, 'unused', {'cursor': ''}, event)
            read.assert_not_called()

    def test_detail_block_enters_existing_backoff_and_honors_retry_after(self):
        board_result = {'ok': True, 'error': None, 'jobs': [], 'truncated': True}
        backoff = self.path.with_name('backoff.json')
        with patch.object(workday_fetch, '_fetch_board', return_value=(BOARD, board_result, {})), \
             patch.object(workday_fetch, 'read_check_candidates_db', return_value=[(BOARD, JOB_ID)]), \
             patch.object(watcher.requests, 'get', return_value=response(429, {}, **{'Retry-After': '7200'})) as get, \
             patch.object(workday_fetch.time, 'time', return_value=10000), \
             patch.object(workday_fetch.time, 'sleep'):
            workday_fetch.collect(CFG, database_url='unused', check_path=self.path, backoff_path=backoff)
            self.assertEqual(json.loads(backoff.read_text()), {'blocks': 1, 'retry_at': 17200})
            self.assertIsNone(workday_fetch.collect(CFG, database_url='unused', check_path=self.path, backoff_path=backoff))
            get.assert_called_once()

    def test_probe_handles_redirects_bad_json_and_retry_date(self):
        from email.utils import format_datetime
        for detail in (response(302, {}, Location='https://evil.test'),
                       response(200, []), response(404, {'errorCode': 'S22', 'httpStatus': 404}),
                       Mock(status_code=200, headers={'Content-Type': 'application/json'},
                            json=Mock(side_effect=ValueError))):
            with self.subTest(detail=detail), patch.object(watcher.requests, 'get', return_value=detail):
                self.assertEqual(workday_fetch.probe_job(BOARD, JOB_ID), ('unknown', None))
        for retry, expected in (('99999999', 31600), ('invalid', 10000),
                                 (format_datetime(datetime.fromtimestamp(12000, timezone.utc)), 12000)):
            with patch.object(watcher.requests, 'get', return_value=response(429, {}, **{'Retry-After': retry})), \
                 patch.object(workday_fetch.time, 'time', return_value=10000):
                self.assertEqual(workday_fetch.probe_job(BOARD, JOB_ID), ('unknown', expected))


    def test_unknown_probe_logs_why_without_untrusted_text(self):
        hostile = 'S99\n[error] fake\x1b[31m'
        cases = [
            (response(403, {'errorCode': 'S99', 'httpStatus': 403}), 'HTTP 403 S99'),
            (response(404, {'errorCode': hostile, 'httpStatus': 404}), 'HTTP 404 no-code'),
            (response(200, {'jobPostingInfo': {}}), 'HTTP 200 no-code'),
            (response(200, []), 'HTTP 200 no-code'),
            (response(302, {}, Location='https://evil.test'), 'HTTP 302 no-code'),
            (Mock(status_code=500, headers={'Content-Type': 'text/html; charset=utf-8'}), 'HTTP 500 no-code'),
            (Mock(status_code=503, headers={'Content-Type': 'text/plain'}), 'HTTP 503 no-code'),
            (watcher.requests.ConnectionError('secret host'), 'ConnectionError'),
        ]
        for detail, reason in cases:
            effect: dict[str, Any] = {'side_effect': detail} if isinstance(detail, Exception) else {'return_value': detail}
            with self.subTest(reason=reason), patch.object(watcher.requests, 'get', **effect), \
                 redirect_stdout(StringIO()) as output:
                self.assertEqual(workday_fetch.probe_job(BOARD, JOB_ID)[0], 'unknown')
                self.assertEqual(output.getvalue(), f'Workday detail check unknown: {BOARD}: {reason}\n')

    def test_conclusive_probes_log_nothing(self):
        for detail in (response(200, {'jobPostingInfo': {'id': 'x'}}),
                       response(403, {'errorCode': 'S22', 'httpStatus': 403})):
            with patch.object(watcher.requests, 'get', return_value=detail), \
                 redirect_stdout(StringIO()) as output:
                self.assertNotEqual(workday_fetch.probe_job(BOARD, JOB_ID)[0], 'unknown')
                self.assertEqual(output.getvalue(), '')


class LaptopImportTests(unittest.TestCase):
    def test_collector_imports_without_psycopg(self):
        # --dry-run and --out must work on a machine without the database driver.
        import subprocess
        import sys
        code = ("import sys; sys.modules['psycopg'] = None; "
                "import workday_fetch; print('imported')")
        result = subprocess.run([sys.executable, '-c', code], cwd=Path(__file__).resolve().parents[1],
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('imported', result.stdout)
