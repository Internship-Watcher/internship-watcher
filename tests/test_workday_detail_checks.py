"""Capped-board regressions: a missing listing is not evidence of removal."""
import json
import os
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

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
            open_ids.difference_update(set(ids) - set(seen))
        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(CFG)), \
             patch.object(pipeline.state_db, 'load_health', return_value={}), \
             patch.object(pipeline.state_db, 'save_health'), \
             patch.object(pipeline.db, 'sync_default_top_companies'), \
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
