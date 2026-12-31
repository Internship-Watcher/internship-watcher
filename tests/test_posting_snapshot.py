import json
import os
import tempfile
import unittest
from pathlib import Path

import psycopg

from publish_postings import publish, read_coverage, read_snapshot


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.now = 10_000_000
        self.write('posting-index', checked=5, total=12, failed=0,
                   jobs={'simplify:1': {'pay': '$23/hour'}})
        for source in ('simplify', 'vanshb03'):
            self.write(source + '-status', closed=[source + ':2'], offers=[])

    def write(self, name, **fields):
        (self.folder / f'.{name}.json').write_text(json.dumps({'updated': self.now, **fields}))

    def test_only_fresh_complete_snapshots(self):
        self.assertEqual(read_snapshot(self.folder, self.now)['posting']['checked'], 5)
        for invalid_time in (self.now + 1, self.now - 3600_000):
            self.write('simplify-status', updated=invalid_time, closed=[], offers=[])
            with self.assertRaises(ValueError):
                read_snapshot(self.folder, self.now)
        self.write('simplify-status', closed=['vanshb03:2'], offers=[])
        with self.assertRaises(ValueError):
            read_snapshot(self.folder, self.now)
        (self.folder / '.simplify-status.json').unlink()
        with self.assertRaises(FileNotFoundError):
            read_snapshot(self.folder, self.now)

    def test_rejects_unexpected_private_fields(self):
        self.write('posting-index', checked=1, total=1, failed=0, jobs={'simplify:1': {'notes': 'private'}})
        with self.assertRaises(ValueError):
            read_snapshot(self.folder, self.now)

    def test_coverage_is_from_this_publication_and_exact(self):
        path = self.folder / '.posting-index.json.coverage'
        rows = [f'simplify:{i}' for i in range(5)]
        data = {'updated': self.now, 'started': self.now - 1, 'checked': rows}
        posting = read_snapshot(self.folder, self.now)['posting']
        path.write_text(json.dumps(data))
        self.assertEqual(read_coverage(self.folder, posting), (self.now - 1, rows))
        for change in ({'updated': 1}, {'started': self.now + 1}, {'checked': rows[:4] + rows[:1]}):
            path.write_text(json.dumps(data | change))
            with self.assertRaises(ValueError):
                read_coverage(self.folder, posting)

    @unittest.skipUnless(os.getenv('TEST_DATABASE_URL'), 'requires disposable PostgreSQL')
    def test_publish_and_public_read_only(self):
        payload = read_snapshot(self.folder, self.now)
        with psycopg.connect(os.environ['TEST_DATABASE_URL']) as conn, conn.transaction(force_rollback=True):
            conn.execute('delete from public.posting_snapshot')
            publish(conn, payload)
            payload['posting']['updated'] += 1
            publish(conn, payload)
            with self.assertRaises(ValueError):
                publish(conn, read_snapshot(self.folder, self.now))
            for role in ('anon', 'authenticated'):
                conn.execute(f'set local role {role}')
                self.assertEqual(conn.execute('select payload from public.posting_snapshot').fetchall(), [(payload,)])
                with self.assertRaises(psycopg.errors.InsufficientPrivilege), conn.transaction():
                    conn.execute('delete from public.posting_snapshot')
                conn.execute('reset role')
