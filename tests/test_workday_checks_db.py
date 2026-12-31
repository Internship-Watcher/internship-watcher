"""Real SQL/role checks; run against a disposable local TEST_DATABASE_URL only."""
import os
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import psycopg

import db
import workday_results

TEST_URL = os.environ.get('TEST_DATABASE_URL', '')
ROOT = Path(__file__).resolve().parents[1]
BOARD = 'nvidia/NVIDIAExternalCareerSite/wd5'


@unittest.skipUnless(TEST_URL, 'set TEST_DATABASE_URL to run Postgres tests')
class WorkdayChecksDatabaseTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {'DATABASE_URL': TEST_URL})
        env.start()
        self.addCleanup(env.stop)
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute('drop schema if exists public cascade')
            conn.execute('create schema public')
            conn.execute('drop schema if exists auth cascade')
            for role in ('anon', 'authenticated', 'service_role'):
                conn.execute(f'drop role if exists {role}')
            conn.execute((ROOT / 'supabase/tests/local_auth_stub.sql').read_bytes())
            for name in ('20261126000000_init.sql', '20261129000000_workday_results.sql',
                         '20261214000400_workday_check_candidates.sql',
                         '20270101000500_workday_link_candidates.sql'):
                conn.execute((ROOT / 'supabase/migrations' / name).read_bytes())
            # The alerts migration needs the whole schema; these tests need only its columns.
            conn.execute("""alter table public.jobs add column posted_at timestamptz,
                            add column alert_suppressed boolean not null default false""")
        self.first = datetime.now(timezone.utc) - timedelta(hours=2)
        jobs = [{'id': f'workday:{BOARD}:/job/A/{i:03}', 'company': 'NVIDIA', 'title': 'Intern',
                 'url': f'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/A/{i:03}'}
                for i in range(105)]
        self.ids = [job['id'] for job in jobs]
        db.upsert_jobs(jobs + [{'id': 'greenhouse:other:1', 'url': 'https://example.com/1'}], self.first)

    def restricted_connection(self):
        conn = psycopg.connect(TEST_URL)
        conn.execute('set role workday_laptop')
        return conn

    def test_processed_timestamp_omits_data_on_the_wire(self):
        stamp = datetime.now(timezone.utc) - timedelta(minutes=10)
        results = {'schema': 1, 'fetched_at': stamp.isoformat(), 'boards': {}}
        with patch.object(workday_results, '_connect', side_effect=lambda url: self.restricted_connection()):
            workday_results.write_results_db('unused', results)
            with patch.object(workday_results, 'decompress_json', wraps=workday_results.decompress_json) as decode:
                self.assertEqual(workday_results.read_results_db('unused', [BOARD], processed_at=stamp),
                                 workday_results.UnchangedResults(stamp))
                decode.assert_not_called()
            later = stamp + timedelta(minutes=1)
            results['fetched_at'] = later.isoformat()
            workday_results.write_results_db('unused', results)
            self.assertEqual(workday_results.read_results_db('unused', [BOARD], processed_at=stamp), results)

    def test_candidate_rotation_bound_scope_and_seen_exclusion_as_laptop(self):
        seen = {self.ids[0]}
        with patch.object(workday_results, '_connect', side_effect=lambda url: self.restricted_connection()):
            first = workday_results.read_check_candidates_db('unused', [BOARD], seen)
            second = workday_results.read_check_candidates_db('unused', [BOARD], seen, first[-1][1])
            third = workday_results.read_check_candidates_db('unused', [BOARD], seen, second[-1][1])
            # The new read grant does not disturb the existing restricted write path.
            results = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(),
                       'boards': {BOARD: {'ok': True, 'error': None, 'jobs': [],
                                         'truncated': True, 'checks': {self.ids[1]: 'live'}}}}
            workday_results.write_results_db('unused', results)
            self.assertEqual(workday_results.read_results_db('unused', [BOARD]), results)
        self.assertEqual(len(first), 50)
        self.assertEqual(len(second), 50)
        self.assertEqual(len(third), 50)
        self.assertEqual({id for board, id in first + second + third}, set(self.ids) - seen)
        self.assertTrue(all(board == BOARD for board, id in first + second + third))
        with self.restricted_connection() as conn:
            self.assertEqual(conn.execute('select count(*) from public.workday_check_candidates').fetchall()[0][0], 105)
        for sql in ('select * from public.jobs', 'select * from public.profiles',
                    'update public.workday_check_candidates set id = id',
                    'delete from public.workday_check_candidates'):
            with self.subTest(sql=sql), self.assertRaises(psycopg.errors.InsufficientPrivilege):
                with self.restricted_connection() as conn:
                    conn.execute(sql)
        for role in ('anon', 'authenticated'):
            with self.subTest(role=role), self.assertRaises(psycopg.errors.InsufficientPrivilege):
                with psycopg.connect(TEST_URL) as conn:
                    conn.execute(f'set role {role}')
                    conn.execute('select * from public.workday_check_candidates')

    def test_explicit_closure_preserves_live_unknown_seen_and_newer_sightings(self):
        checked_at = self.first + timedelta(hours=1)
        now = checked_at + timedelta(minutes=10)
        removed, live, unknown, seen, newer = self.ids[:5]
        with psycopg.connect(TEST_URL) as conn:
            conn.execute('update public.jobs set last_seen = %s where id = %s', (now, newer))
        db.close_confirmed_workday_jobs({removed, seen, newer, 'greenhouse:other:1'}, {seen}, now, checked_at)
        with psycopg.connect(TEST_URL) as conn:
            rows = dict(conn.execute('select id, closed_at from public.jobs').fetchall())
            candidates = {row[0] for row in conn.execute('select id from public.workday_check_candidates')}
        self.assertEqual(rows[removed], checked_at)
        for job_id in (live, unknown, seen, newer, 'greenhouse:other:1'):
            self.assertIsNone(rows[job_id])
        self.assertNotIn(removed, candidates)
        # Reopened job is protected against replay of the previous laptop result.
        db.upsert_jobs([{'id': removed, 'url': 'https://example.com/reopened'}], now)
        db.close_confirmed_workday_jobs({removed}, set(), now, checked_at)
        with psycopg.connect(TEST_URL) as conn:
            self.assertIsNone(conn.execute('select closed_at from public.jobs where id = %s', (removed,)).fetchall()[0][0])
