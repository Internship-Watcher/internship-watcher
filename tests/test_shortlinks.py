"""Shortlinks must acquire the same exact identity as the original posting."""
import json
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

import db
import pipeline
import state_db
import watcher
from job_utils import job_identity


SHORT = 'https://go.vansh.nyc/1Im'
# Public feed and Location header observed on 2026-12-14.
TARGET = 'https://jobs.nvidia.com/careers/job/893398824101'


class ActiveJobWindowTests(unittest.TestCase):
    def test_pay_index_and_vansh_recovery_use_open_job_last_seen(self):
        index = (Path(__file__).resolve().parents[1] / "site/scripts/index-postings.mjs").read_text()
        with self.subTest(target="pay index"):
            self.assertIn('.gte("last_seen", since)', index)
        with self.subTest(target="shortlinks"):
            conn = MagicMock()
            with patch.object(db, "connect", return_value=conn):
                db.load_unresolved_vansh_jobs(datetime.now(timezone.utc))
            query = conn.__enter__.return_value.execute.call_args.args[0]
            self.assertRegex(query, r"closed_at is null then last_seen else first_seen")


class ShortlinkStorageTests(unittest.TestCase):
    def test_writes_compressed_and_reads_both_formats(self):
        cache: state_db.ShortlinkState = {'links': {str(i): {'url': TARGET} for i in range(100)}, 'retry_at': 0}
        connection = Mock()
        connection.__enter__ = Mock(return_value=connection)
        connection.__exit__ = Mock(return_value=False)
        result = connection.execute.return_value
        with patch.object(state_db, '_connect', return_value=connection):
            result.fetchone.return_value = (cache,)
            self.assertEqual(state_db.load_shortlinks(), cache)
            state_db.save_shortlinks(cache)
            stored = connection.execute.call_args.args[1][0].obj
            self.assertLess(len(json.dumps(stored)), len(json.dumps(cache)) // 2)
            result.fetchone.return_value = (stored,)
            self.assertEqual(state_db.load_shortlinks(), cache)
            result.fetchone.return_value = ({'zlib_b64': '!!!!'},)
            with self.assertRaises(ValueError):
                state_db.load_shortlinks()


class ShortlinkPipelineTests(unittest.TestCase):
    def setUp(self):
        loader = patch.object(watcher, 'WORKDAY_RESULTS_LOADER', None)
        loader.start()
        self.addCleanup(loader.stop)
        health = patch.object(watcher, 'SOURCE_HEALTH', {})
        health.start()
        self.addCleanup(health.stop)

    def test_pipeline_resolves_shortlink_after_upsert_without_changing_feed_id(self):
        job = {'id': 'vanshb03:f5243bbd-b00b-42b4-8959-b3e5d483e38a',
               'company': 'NVIDIA', 'title': 'Developer Technology Intern, AI',
               'location': 'Santa Clara, CA', 'terms': ['Summer 2027'], 'url': SHORT}
        jobs = watcher.DiscoveredJobs([job], {})
        response = Mock(status_code=302, headers={'Location': TARGET})
        # No database or network I/O: exercise the actual scheduled entrypoint.
        connection = MagicMock()
        connection.__enter__.return_value = connection
        connection.execute.return_value.fetchone.return_value = None
        with patch.object(pipeline.state_db, '_connect', return_value=connection), \
             patch.object(pipeline.watcher, 'discover', return_value=jobs), \
             patch.object(pipeline.db, 'load_unresolved_vansh_jobs', return_value=[]), \
             patch.object(pipeline.db, 'update_resolved_job_urls', return_value=1) as backfill, \
             patch.object(pipeline.db, 'sync_default_top_companies'), \
             patch.object(pipeline.db, 'connect'), \
             patch.object(pipeline.db, 'refresh_feed_snapshot'), \
             patch.object(pipeline.db, 'close_missing_feed_jobs'), \
             patch.object(pipeline.db, 'close_missing_jobs'), \
             patch.object(pipeline.db, 'upsert_jobs', return_value={job['id']}) as upsert, \
             patch('requests.head', return_value=response), \
             patch('net_safety.is_public_url', return_value=True):
            pipeline.main()
        saved = upsert.call_args.args[0][0]
        self.assertEqual(saved['id'], job['id'])
        self.assertEqual(saved['url'], SHORT)
        updated = backfill.call_args.args[0][0]
        self.assertEqual(updated['id'], job['id'])
        self.assertEqual(job_identity(updated), job_identity({'url': TARGET}))
        self.assertEqual(updated['url'], TARGET)

    def test_pipeline_reuses_persisted_cache_and_backfills_without_reopening(self):
        import copy
        import json
        current = {'id': 'vanshb03:current', 'url': SHORT}
        old = {'id': 'vanshb03:old', 'url': SHORT}
        persisted = {'links': {'1Im': {'url': TARGET}}}
        jobs = watcher.DiscoveredJobs([current], {}, feed_present_ids={'vanshb03': {'vanshb03:current'}})
        cfg = {'companies': [], 'simplify': {'enabled': False}, 'vanshb03': {'enabled': True}}
        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(cfg)), \
             patch.object(pipeline.state_db, 'load_health', return_value={}), \
             patch.object(pipeline.state_db, 'save_health'), \
             patch.object(pipeline.state_db, 'load_shortlink_parts', return_value=copy.deepcopy(persisted)), \
             patch.object(pipeline.state_db, 'save_shortlink_parts') as save, \
             patch.object(pipeline.db, 'load_unresolved_vansh_jobs', return_value=[old]), \
             patch.object(pipeline.db, 'update_resolved_job_urls') as backfill, \
             patch.object(pipeline.db, 'sync_default_top_companies'), \
             patch.object(pipeline.db, 'connect'), \
             patch.object(pipeline.db, 'refresh_feed_snapshot'), \
             patch.object(pipeline.db, 'close_missing_feed_jobs') as close, \
             patch.object(pipeline.db, 'close_missing_jobs'), \
             patch.object(pipeline.db, 'upsert_jobs', return_value=set()) as upsert, \
             patch('requests.head') as head, patch('requests.get') as get, \
             patch.object(watcher, 'discover', return_value=jobs):
            self.assertEqual(pipeline.main(), 0)
        head.assert_not_called()
        get.assert_not_called()
        save.assert_not_called()  # no cache churn on an unchanged run
        self.assertEqual(upsert.call_args.args[0], [current])
        self.assertEqual(current['url'], TARGET)
        backfill.assert_called_once_with([{'id': 'vanshb03:old', 'url': TARGET}], {'vanshb03:old': SHORT})
        self.assertEqual(close.call_args.args[0], {'vanshb03': {'vanshb03:current'}})

    def test_cache_write_failure_keeps_job_writes_and_skips_backfill(self):
        import json
        cfg = {'companies': [], 'simplify': {'enabled': False}, 'vanshb03': {'enabled': True}}
        job = {'id': 'vanshb03:current', 'url': SHORT}
        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(cfg)), \
             patch.object(pipeline.state_db, 'load_health', return_value={}), \
             patch.object(pipeline.state_db, 'load_shortlink_parts', return_value={}), \
             patch.object(pipeline.state_db, 'save_shortlink_parts', side_effect=RuntimeError('cache unavailable')), \
             patch.object(pipeline.db, 'load_unresolved_vansh_jobs', return_value=[]), \
             patch.object(pipeline.db, 'update_resolved_job_urls') as backfill, \
             patch.object(pipeline.db, 'upsert_jobs', return_value={job['id']}) as upsert, \
             patch.object(pipeline.db, 'sync_default_top_companies'), \
             patch.object(pipeline.db, 'connect'), \
             patch.object(pipeline.db, 'close_missing_feed_jobs'), \
             patch.object(pipeline.db, 'close_missing_jobs'), \
             patch.object(pipeline.db, 'refresh_feed_snapshot') as refresh, \
             patch.object(pipeline.state_db, 'save_health') as health, \
             patch.object(pipeline, 'publish_monitor_health') as handoff, \
             patch('requests.head', return_value=Mock(status_code=302, headers={'Location': TARGET})), \
             patch('net_safety.is_public_url', return_value=True), \
             patch.object(watcher, 'discover', return_value=[job]):
            self.assertEqual(pipeline.main(), 1)
        backfill.assert_not_called()
        upsert.assert_called_once()
        self.assertEqual(upsert.call_args.args[0], [job])
        self.assertEqual(job['url'], SHORT)
        refresh.assert_called_once_with()
        health.assert_called_once()
        handoff.assert_called_once()


class ShortlinkResolverTests(unittest.TestCase):
    def setUp(self):
        import shortlinks
        self.resolver = shortlinks
        self.cache = {}
        self.head = patch('shortlinks.requests.head').start()
        self.get = patch('shortlinks.requests.get').start()
        self.public = patch('net_safety.is_public_url', return_value=True).start()
        self.sleep = patch('shortlinks.time.sleep').start()
        self.addCleanup(patch.stopall)
        self.head.return_value = self.response(302, TARGET + '?utm_source=vansh')

    @staticmethod
    def response(status, location=None, **headers):
        return Mock(status_code=status, headers={**headers, **({'location': location} if location else {})})

    @staticmethod
    def job(key='1Im', **fields):
        return {'id': 'vanshb03:' + key, 'url': 'https://go.vansh.nyc/' + key, **fields}

    def resolve(self, jobs):
        self.resolver.resolve_jobs(jobs, self.cache)

    def test_exact_target_preserves_meaningful_query_and_never_fetches_ats(self):
        self.head.return_value = self.response(302, TARGET + '?utm_source=vansh&jobId=123#apply')
        jobs = [self.job()]
        self.resolve(jobs)
        self.assertEqual(jobs[0]['url'], TARGET + '?jobId=123#apply')
        self.assertFalse(self.head.call_args.kwargs['allow_redirects'])
        self.assertTrue(self.head.call_args.kwargs['stream'])
        self.assertEqual(self.head.call_args.kwargs['timeout'], (3, 5))
        self.head.return_value.close.assert_called_once()
        self.get.assert_not_called()

    def test_same_id_resolved_once_across_rows_and_runs(self):
        jobs = [self.job(), self.job(url=SHORT + '?utm_source=feed')]
        self.resolve(jobs)
        self.resolve([self.job()])
        self.head.assert_called_once()
        self.assertEqual([j['url'] for j in jobs], [TARGET, TARGET])
        self.assertEqual(self.cache['links']['1Im'], {'url': TARGET})

    def test_failed_lookup_keeps_original_and_retries_only_after_backoff(self):
        import requests
        self.head.side_effect = requests.Timeout()
        job = self.job()
        with patch('shortlinks.time.time', return_value=100):
            self.resolve([job])
            self.resolve([self.job()])
        self.assertEqual(job['url'], SHORT)
        self.head.assert_called_once()
        self.assertEqual(self.cache['links']['1Im']['retry_at'], 86500)
        with patch('shortlinks.time.time', return_value=86501):
            self.resolve([self.job()])
        self.assertEqual(self.head.call_count, 2)

    def test_get_fallback_only_reads_headers_and_closes_response(self):
        for status in (200, 405, 501):
            with self.subTest(status=status):
                self.cache = {}
                self.head.return_value = self.response(status)
                self.get.return_value = self.response(302, TARGET)
                jobs = [self.job()]
                self.resolve(jobs)
                self.assertEqual(jobs[0]['url'], TARGET)
                self.get.return_value.close.assert_called_once()
                self.assertFalse(self.get.call_args.kwargs['allow_redirects'])
                self.assertTrue(self.get.call_args.kwargs['stream'])
                self.sleep.assert_called()

    def test_short_domain_hops_relative_links_and_cycles_are_bounded(self):
        self.head.side_effect = [self.response(302, '/next'), self.response(302, TARGET)]
        jobs = [self.job()]
        self.resolve(jobs)
        self.assertEqual(jobs[0]['url'], TARGET)
        self.assertEqual(self.head.call_args.args[0], 'https://go.vansh.nyc/next')
        self.head.reset_mock(side_effect=True)
        self.head.return_value = self.response(302, SHORT)
        self.cache = {}
        jobs = [self.job()]
        self.resolve(jobs)
        self.head.assert_called_once()
        self.assertEqual(jobs[0]['url'], SHORT)

    def test_alias_hops_are_cached_by_their_own_ids_too(self):
        self.head.side_effect = [self.response(302, '/alias'), self.response(302, TARGET)]
        jobs = [self.job(), self.job('alias')]
        self.resolve(jobs)
        self.assertEqual(self.head.call_count, 2)
        self.assertEqual([j['url'] for j in jobs], [TARGET, TARGET])
        self.assertEqual(self.cache['links']['alias'], {'url': TARGET})

    def test_budget_exhaustion_defers_instead_of_negative_caching_a_valid_id(self):
        self.head.return_value = self.response(405)
        self.get.return_value = self.response(302, TARGET)
        jobs = [self.job()]
        with patch('shortlinks.MAX_REQUESTS', 1):
            self.resolve(jobs)
        self.assertNotIn('1Im', self.cache['links'])
        self.resolve(jobs)
        self.assertEqual(jobs[0]['url'], TARGET)

    def test_unsafe_or_missing_targets_never_replace_shortlink(self):
        for target in (None, 'javascript:alert(1)', 'https://u:p@jobs.example/a',
                       'https://jobs.example:8443/a', 'https://jobs.example/a\n',
                       'https://go.vansh.nyc/', 'https://[bad'):
            with self.subTest(target=target):
                self.cache = {}
                self.public.return_value = target is None or target.startswith('https:')
                self.head.return_value = self.response(302, target)
                job = self.job()
                self.resolve([job])
                self.assertEqual(job['url'], SHORT)
        self.cache = {}
        self.public.return_value = False
        self.head.return_value = self.response(302, 'http://127.0.0.1/private')
        job = self.job()
        self.resolve([job])
        self.assertEqual(job['url'], SHORT)
        self.get.assert_not_called()

    def test_only_vansh_source_and_exact_short_domain_are_requested(self):
        jobs = [self.job(id='simplify:other'), self.job(url='https://go.vansh.nyc.evil/1Im'),
                self.job(url='https://user@go.vansh.nyc/1Im'), self.job(url=TARGET)]
        self.resolve(jobs)
        self.head.assert_not_called()

    def test_request_budget_includes_get_fallback_and_cached_rows_still_apply(self):
        self.head.return_value = self.response(405)
        self.get.return_value = self.response(302, TARGET)
        self.cache = {'links': {'cached': {'url': TARGET}}}
        jobs = [self.job(str(i)) for i in range(5)] + [self.job('cached')]
        with patch('shortlinks.MAX_REQUESTS', 3):
            self.resolve(jobs)
        self.assertEqual(self.head.call_count + self.get.call_count, 3)
        self.assertEqual(jobs[0]['url'], TARGET)
        self.assertEqual(jobs[-1]['url'], TARGET)
        self.assertNotIn('4', self.cache['links'])

    def test_wall_clock_budget_stops_new_requests(self):
        with patch('shortlinks.time.monotonic', side_effect=[0, 61]):
            self.resolve([self.job()])
        self.head.assert_not_called()
        self.assertNotIn('1Im', self.cache['links'])

    def test_request_cap_and_pacing(self):
        jobs = [self.job(str(i)) for i in range(41)]
        with patch('shortlinks.time.monotonic', return_value=0):
            self.resolve(jobs)
        self.assertEqual(self.head.call_count, 40)
        self.assertEqual([call.args for call in self.sleep.call_args_list], [(0.5,)] * 39)
        self.assertEqual(jobs[-1]['url'], 'https://go.vansh.nyc/40')

    def test_rate_limit_pauses_all_requests_across_runs_but_not_cached_hits(self):
        self.head.return_value = self.response(429, **{'retry-after': '7200'})
        self.cache = {'links': {'cached': {'url': TARGET}}}
        with patch('shortlinks.time.time', return_value=100):
            self.resolve([self.job(), self.job('other')])
            jobs = [self.job('new'), self.job('cached')]
            self.resolve(jobs)
        self.head.assert_called_once()
        self.assertEqual(self.cache['retry_at'], 7300)
        self.assertEqual(jobs[-1]['url'], TARGET)

    def test_retry_after_http_date_and_invalid_values(self):
        self.assertEqual(self.resolver._retry_delay('Thu, 01 Jan 1970 02:00:00 GMT', 0), 7200)
        self.assertEqual(self.resolver._retry_delay('invalid', 0), 3600)
        self.assertEqual(self.resolver._retry_delay('999999999', 0), 86400)
