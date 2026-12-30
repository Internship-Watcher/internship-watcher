import json
import unittest
from datetime import datetime, timezone
from unittest.mock import Mock, patch

import pipeline
import watcher
import workday_fetch
import workday_results


BOARD = 'nvidia/NVIDIAExternalCareerSite/wd5'
COMPANY = {'name': 'NVIDIA', 'ats': 'workday', 'tenant': 'nvidia',
           'site': 'NVIDIAExternalCareerSite', 'host': 'wd5'}
CFG = {'companies': [COMPANY], 'simplify': {'enabled': False},
       'vanshb03': {'enabled': False}, 'jobright': {'enabled': False}}


class WorkdayPageCapTests(unittest.TestCase):
    def setUp(self):
        watcher.SOURCE_HEALTH.clear()
        self.addCleanup(watcher.SOURCE_HEALTH.clear)
        self.addCleanup(setattr, watcher, 'WORKDAY_RESULTS_LOADER', None)
        watcher.WORKDAY_RESULTS_LOADER = None

    def test_capped_board_keeps_previously_open_job_in_both_paths(self):
        facets = {'workerSubType': ['intern']}
        postings = [{'externalPath': f'/job/A/{i}', 'title': 'Intern', 'locationsText': 'USA'}
                    for i in range(41)]
        def response(*args, **kwargs):
            self.assertEqual(kwargs['json']['appliedFacets'], facets)
            offset = kwargs['json']['offset']
            return Mock(status_code=200, headers={}, json=lambda: {'total': 41, 'jobPostings': postings[offset:offset + 20]})
        past_cap = f'workday:{BOARD}:/job/A/40'
        for laptop in (False, True):
            with self.subTest(laptop=laptop):
                watcher.SOURCE_HEALTH.clear()
                watcher.WORKDAY_RESULTS_LOADER = None
                cfg = {**CFG, 'companies': [{**COMPANY, 'max_pages': 1, 'workday_facets': facets}],
                       **({'workday_source': 'laptop'} if laptop else {})}
                if laptop:
                    with patch.object(watcher.requests, 'post', side_effect=response):
                        data = workday_fetch.collect(cfg, dry_run=True)
                    workday_results.validate_results(data, [BOARD])
                else:
                    data = None
                open_ids = {past_cap}
                def upsert(jobs, now, *, conn, workday_checked_at=None):
                    open_ids.update(job['id'] for job in jobs)
                    return set()
                def close(sources, seen, now, **kwargs):
                    if f'workday:{BOARD}' in sources:
                        open_ids.intersection_update(seen)
                with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(cfg)), \
                     patch.object(pipeline.state_db, 'load_health', return_value={}), \
                     patch.object(pipeline.state_db, 'save_health') as save, \
                     patch.object(pipeline.db, 'sync_default_top_companies'), \
                     patch.object(pipeline.db, 'connect'), \
                     patch.object(pipeline.db, 'refresh_feed_snapshot'), \
                     patch.object(pipeline.db, 'upsert_jobs', side_effect=upsert), \
                     patch.object(pipeline.db, 'close_missing_jobs', side_effect=close), \
                     patch.object(workday_results, 'read_results_db', return_value=data), \
                     patch.dict('os.environ', {'DATABASE_URL': 'unused'}), \
                     patch.object(watcher.requests, 'post', side_effect=response) as post, \
                     patch.object(watcher.time, 'sleep'):
                    self.assertEqual(pipeline.main(), 0)
                self.assertEqual(post.call_count, 0 if laptop else 1)
                self.assertTrue(save.call_args.args[0]['sources'][watcher.board_url('workday', BOARD)]['truncated'])
                self.assertIn(f'workday:{BOARD}:/job/A/0', open_ids)
                self.assertIn(past_cap, open_ids)

    def test_laptop_legacy_metadata_and_validation(self):
        job = {'id': f'workday:{BOARD}:/job/A/0', 'title': 'Intern', 'location': '',
               'url': 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/A/0',
               'posted_date': None}
        for extra, expected in (({}, True), ({'total': 1}, False), ({'total': 2}, True),
                                ({'truncated': False}, False), ({'truncated': True}, True)):
            result = {'ok': True, 'error': None, 'jobs': [job], **extra}
            data = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(),
                    'boards': {BOARD: result}}
            with self.subTest(extra=extra):
                workday_results.validate_results(data, [BOARD])
                with patch.object(watcher, 'WORKDAY_RESULTS_LOADER', return_value=data):
                    watcher.discover(CFG)
                self.assertEqual(watcher.SOURCE_HEALTH[watcher.board_url('workday', BOARD)]['truncated'], expected)
        for extra in ({'truncated': 1}, {'total': True}, {'total': -1}):
            data['boards'][BOARD] = {'ok': True, 'error': None, 'jobs': [job], **extra}
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                workday_results.validate_results(data, [BOARD])

    def test_incomplete_pages_never_authorize_absence_closure(self):
        good = lambda i: {'externalPath': f'/job/A/{i}', 'title': 'Intern', 'locationsText': 'USA'}
        cases = [([good(i) for i in range(19)], None, 150),
                 ([good(0), {'title': 'bad'}], None, 2),
                 ([good(i) for i in range(20)], [good(19), good(20)], 22)]
        for first, second, total in cases:
            with self.subTest(total=total):
                watcher.SOURCE_HEALTH.clear()
                pages = [first] + ([second] if second is not None else [])
                responses = [Mock(status_code=200, headers={}, json=lambda items=items: {'total': total, 'jobPostings': items}) for items in pages]
                with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(CFG)), \
                     patch.object(pipeline.state_db, 'load_health', return_value={}), \
                     patch.object(pipeline.state_db, 'save_health'), \
                     patch.object(pipeline.db, 'sync_default_top_companies'), \
                     patch.object(pipeline.db, 'connect'), \
                     patch.object(pipeline.db, 'refresh_feed_snapshot'), \
                     patch.object(pipeline.db, 'upsert_jobs', return_value=set()), \
                     patch.object(pipeline.db, 'close_missing_jobs') as close, \
                     patch.object(watcher.requests, 'post', side_effect=responses), \
                     patch.object(watcher.time, 'sleep'):
                    pipeline.main()
                    self.assertNotIn(f'workday:{BOARD}', close.call_args.args[0])

    def test_total_that_changes_between_pages(self):
        postings = [{'externalPath': f'/job/A/{i}', 'title': 'Intern', 'locationsText': 'USA'}
                    for i in range(40)]
        # Workday often reports 0 after the first page; only a higher total means missed jobs.
        for later_total, truncated in ((41, True), (40, False), (0, False), (None, False)):
            with self.subTest(later_total=later_total):
                watcher.SOURCE_HEALTH.clear()
                pages = [{'total': 40, 'jobPostings': postings[:20]},
                         {'total': later_total, 'jobPostings': postings[20:]}]
                with patch.object(watcher.requests, 'post', side_effect=[
                        Mock(status_code=200, headers={}, json=lambda page=page: page) for page in pages]) as post, \
                     patch.object(watcher.time, 'sleep'):
                    self.assertEqual(len(watcher.fetch_workday(BOARD, max_pages=5)), 40)
                # An extra request that fails would discard the jobs already read.
                self.assertEqual(post.call_count, 2)
                health = watcher.SOURCE_HEALTH[watcher.board_url('workday', BOARD)]
                self.assertEqual(health.get('truncated', False), truncated)

    def test_empty_legacy_laptop_result_is_capped(self):
        for metadata in ({'truncated': False}, {'total': 0}):
            with self.subTest(metadata=metadata):
                result = {'ok': True, 'error': None, 'jobs': [], **metadata}
                data = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(),
                        'boards': {BOARD: result}}
                workday_results.validate_results(data, [BOARD])
                with patch.object(watcher, 'WORKDAY_RESULTS_LOADER', return_value=data):
                    found = watcher.discover(CFG)
                self.assertEqual(found.boards[f'workday:{BOARD}'], [])
                self.assertTrue(watcher.SOURCE_HEALTH[watcher.board_url('workday', BOARD)]['truncated'])

    def test_complete_direct_board_allows_closure_and_persists_attempt(self):
        response = Mock(status_code=200, headers={}, json=lambda: {'total': 1, 'jobPostings': [{'externalPath': '/job/A/0', 'title': 'Intern', 'locationsText': 'USA'}]})
        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(CFG)), \
             patch.object(pipeline.state_db, 'load_health', return_value={}), \
             patch.object(pipeline.state_db, 'save_health') as save, \
             patch.object(pipeline.db, 'sync_default_top_companies'), \
             patch.object(pipeline.db, 'connect'), \
             patch.object(pipeline.db, 'refresh_feed_snapshot'), \
             patch.object(pipeline.db, 'upsert_jobs', return_value=set()), \
             patch.object(pipeline.db, 'close_missing_jobs') as close, \
             patch.object(watcher.requests, 'post', return_value=response):
            self.assertEqual(pipeline.main(), 0)
        self.assertIn(f'workday:{BOARD}', close.call_args.args[0])
        self.assertIn('last_attempt', save.call_args.args[0]['sources'][watcher.board_url('workday', BOARD)])

    def test_empty_faceted_board_is_never_eligible_for_closure(self):
        cfg = {**CFG, 'companies': [{**COMPANY, 'workday_facets': {'workerSubType': ['intern']}}]}
        response = Mock(status_code=200, headers={}, json=lambda: {'total': 0, 'jobPostings': []})
        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(cfg)), \
             patch.object(pipeline.state_db, 'load_health', return_value={}), \
             patch.object(pipeline.state_db, 'save_health'), \
             patch.object(pipeline.db, 'sync_default_top_companies'), \
             patch.object(pipeline.db, 'connect'), \
             patch.object(pipeline.db, 'refresh_feed_snapshot'), \
             patch.object(pipeline.db, 'upsert_jobs', return_value=set()), \
             patch.object(pipeline.db, 'close_missing_jobs') as close, \
             patch.object(watcher.requests, 'post', return_value=response):
            self.assertEqual(pipeline.main(), 0)
        self.assertEqual(close.call_args.args[0], set())

    def test_laptop_and_pipeline_use_configured_search(self):
        cfg = {**CFG, 'workday_source': 'laptop',
               'companies': [{**COMPANY, 'workday_searches': [{'search_text': 'internship'}]}]}
        response = Mock(status_code=200, headers={}, json=lambda: {'total': 1, 'jobPostings': [{'externalPath': '/job/A/0', 'title': 'Intern', 'locationsText': 'USA'}]})
        missing = f'workday:{BOARD}:/job/A/1'
        with patch.object(watcher.requests, 'post', return_value=response) as post, \
             patch.object(workday_fetch, 'read_check_candidates_db', return_value=[(BOARD, missing)]) as candidates, \
             patch.object(workday_fetch, 'probe_job', return_value=('live', None)) as probe, \
             patch.object(workday_fetch.time, 'sleep'):
            data = workday_fetch.collect(cfg, dry_run=True, database_url='unused')
        self.assertEqual(post.call_args.kwargs['json']['searchText'], 'internship')
        self.assertTrue(data['boards'][BOARD]['truncated'])
        self.assertEqual(candidates.call_args.args[1], [BOARD])
        probe.assert_called_once_with(BOARD, missing)
        self.assertEqual(data['boards'][BOARD]['checks'], {missing: 'live'})
        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(cfg)), \
             patch.object(pipeline.state_db, 'load_health', return_value={}), \
             patch.object(pipeline.state_db, 'save_health') as save, \
             patch.object(pipeline.db, 'sync_default_top_companies'), \
             patch.object(pipeline.db, 'connect'), \
             patch.object(pipeline.db, 'refresh_feed_snapshot'), \
             patch.object(pipeline.db, 'upsert_jobs', return_value=set()), \
             patch.object(pipeline.db, 'close_missing_jobs') as close, \
             patch.object(workday_results, 'read_results_db', return_value=data), \
             patch.object(pipeline, 'os', Mock(environ={'DATABASE_URL': 'unused'})):
            self.assertEqual(pipeline.main(), 0)
        self.assertEqual(close.call_args.args[0], set())
        self.assertIn(missing, close.call_args.kwargs['workday_present_ids'])
        health = save.call_args.args[0]
        self.assertTrue(health['sources'][watcher.board_url('workday', BOARD)]['ok'])
        self.assertEqual(health['failed_sources'], 0)

    def test_complete_faceted_result_is_truncated_but_healthy(self):
        cfg = {**CFG, 'companies': [{**COMPANY, 'workday_facets': {'workerSubType': ['intern']}}]}
        posting = {'externalPath': '/job/A/0', 'title': 'Intern', 'locationsText': 'USA'}
        response = Mock(status_code=200, headers={}, json=lambda: {'total': 1, 'jobPostings': [posting]})
        with patch.object(watcher.requests, 'post', return_value=response):
            found = watcher.discover(cfg)
        record = watcher.SOURCE_HEALTH[watcher.board_url('workday', BOARD)]
        self.assertTrue(record.get('truncated', False))
        self.assertTrue(record['ok'])
        self.assertEqual(len(found.boards[f'workday:{BOARD}']), 1)

    def test_narrowed_board_ignores_complete_flag_from_older_laptop(self):
        job = {'id': f'workday:{BOARD}:/job/A/0', 'title': 'Intern', 'location': '',
               'url': 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/A/0'}
        data = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(),
                'boards': {BOARD: {'ok': True, 'error': None, 'jobs': [job], 'truncated': False}}}
        cfg = {**CFG, 'companies': [{**COMPANY, 'workday_searches': [{'search_text': 'internship'}]}]}
        with patch.object(watcher, 'WORKDAY_RESULTS_LOADER', return_value=data):
            watcher.discover(cfg)
        self.assertTrue(watcher.SOURCE_HEALTH[watcher.board_url('workday', BOARD)]['truncated'])

    def test_complete_run_after_capped_run_closes_missing_jobs(self):
        postings = [{'externalPath': f'/job/A/{i}', 'title': 'Intern', 'locationsText': 'USA'}
                    for i in range(41)]
        for laptop in (False, True):
            with self.subTest(laptop=laptop):
                watcher.SOURCE_HEALTH.clear()
                watcher.WORKDAY_RESULTS_LOADER = None
                cfg = {**CFG, **({'workday_source': 'laptop'} if laptop else {})}
                state = {}
                run = [0]
                def response(*args, **kwargs):
                    offset = kwargs['json']['offset']
                    items = postings[offset:offset + 20] if run[0] == 0 else postings[:1]
                    return Mock(status_code=200, headers={}, json=lambda: {
                        'total': 41 if run[0] == 0 else 1, 'jobPostings': items})
                def load_results(url, boards, *, processed_at=None):
                    job = {'id': f'workday:{BOARD}:/job/A/0', 'title': 'Intern', 'location': 'USA',
                           'url': 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/A/0',
                           'posted_date': None}
                    return {'fetched_at': datetime.now(timezone.utc).isoformat(),
                            'boards': {BOARD: {'ok': True, 'error': None, 'jobs': [job],
                                                'truncated': run[0] == 0}}}
                def save_health(value, *, confirm=None):
                    if confirm is not None:
                        self.assertTrue(confirm())
                    state.clear()
                    state.update(value)
                    return True
                with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(cfg)), \
                     patch.object(pipeline.state_db, 'load_health', side_effect=lambda: dict(state)), \
                     patch.object(pipeline.state_db, 'save_health', side_effect=save_health), \
                     patch.object(pipeline.db, 'sync_default_top_companies'), \
                     patch.object(pipeline.db, 'connect'), \
                     patch.object(pipeline.db, 'refresh_feed_snapshot'), \
                     patch.object(pipeline.db, 'upsert_jobs', return_value=set()), \
                     patch.object(pipeline.db, 'close_missing_jobs') as close, \
                     patch.object(workday_results, 'read_results_db', side_effect=load_results), \
                     patch.dict('os.environ', {'DATABASE_URL': 'unused'}), \
                     patch.object(watcher.requests, 'post', side_effect=response), \
                     patch.object(watcher.time, 'sleep'), \
                     patch.object(watcher.time, 'time', side_effect=lambda: 10000 + run[0] * 7200):
                    pipeline.main()
                    self.assertNotIn(f'workday:{BOARD}', close.call_args.args[0])
                    run[0] = 1
                    pipeline.main()
                    self.assertIn(f'workday:{BOARD}', close.call_args.args[0])
                    self.assertFalse(state['sources'][watcher.board_url('workday', BOARD)].get('truncated', False))

    def test_new_attempt_does_not_retain_old_truncation_on_failure(self):
        url = watcher.board_url('workday', BOARD)
        for laptop in (False, True):
            with self.subTest(laptop=laptop):
                watcher.SOURCE_HEALTH.clear()
                watcher.SOURCE_HEALTH[url] = {'ok': True, 'truncated': True}
                cfg = {**CFG, **({'workday_source': 'laptop'} if laptop else {})}
                with patch.object(watcher, 'WORKDAY_RESULTS_LOADER', (lambda boards: {'boards': {}}) if laptop else None), \
                     patch.object(watcher.requests, 'post', return_value=Mock(status_code=503, headers={})), \
                     patch.object(watcher.time, 'sleep'):
                    watcher.discover(cfg)
                self.assertNotIn('truncated', watcher.SOURCE_HEALTH[url])
