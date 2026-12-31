"""Integration tests for feed publication. Point TEST_DATABASE_URL at a migrated test DB."""
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from threading import Barrier
from typing import LiteralString

import psycopg
from psycopg.types.json import Jsonb

TEST_URL = os.environ.get("TEST_DATABASE_URL", "")
JOB = "simplify:version-test"


@unittest.skipUnless(TEST_URL, "set TEST_DATABASE_URL to run Postgres tests")
class FeedChangesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.conn = psycopg.connect(TEST_URL, autocommit=True)
        self.addCleanup(self.conn.close)
        self.addCleanup(self.clean)
        self.clean()
        self.now = datetime.now(timezone.utc) - timedelta(hours=2)

    def execute(self, sql: LiteralString, params: tuple[object, ...] = ()):
        return self.conn.execute(sql, params)

    def clean(self) -> None:
        self.execute("delete from public.jobs where id = %s", (JOB,))
        self.execute("delete from public.posting_snapshot where generated_ms = 1900000000000")
        self.refresh()

    def refresh(self) -> None:
        self.execute("select public.refresh_feed_snapshot()")

    def version(self):
        row = self.execute("select public.feed_change_head()").fetchone()
        assert row is not None
        return row[0]["version"]

    def changes(self, version: int | None):
        row = self.execute("select public.read_feed_changes(%s)", (version,)).fetchone()
        assert row is not None
        return row[0]

    def insert(self) -> None:
        self.execute("""insert into public.jobs (id, identity, url, source, company, title, first_seen, last_seen)
            values (%s, %s, 'https://example.test/version-test', 'simplify', 'Version Test', 'Intern', %s, %s)
        """, (JOB, JOB, self.now, self.now))

    def test_no_op_add_change_remove_reappear_and_expired_versions(self):
        start = self.version()
        self.refresh()
        self.assertEqual(self.version(), start)
        self.assertEqual(self.changes(start)["jobs"], [])
        self.insert()
        self.refresh()
        self.assertEqual([row["id"] for row in self.changes(start)["jobs"]], [JOB])
        added = self.version()
        tuple_version = self.execute("select xmin from public.feed_change_rows where id = %s", (JOB,)).fetchone()
        self.execute("update public.jobs set last_seen = last_seen + interval '1 hour' where id = %s", (JOB,))
        self.refresh()
        self.assertEqual(self.version(), added)
        self.assertEqual(self.changes(added)["jobs"], [])
        self.assertEqual(self.execute("select xmin from public.feed_change_rows where id = %s", (JOB,)).fetchone(),
                         tuple_version)
        self.execute("update public.jobs set title = 'Edited Intern' where id = %s", (JOB,))
        self.refresh()
        self.assertEqual([row["title"] for row in self.changes(added)["jobs"]], ["Edited Intern"])
        edited = self.version()
        self.execute("update public.jobs set closed_at = now() where id = %s", (JOB,))
        self.refresh()
        self.assertEqual(self.changes(edited)["removed"], [JOB])
        removed = self.version()
        self.execute("update public.feed_change_rows set removed_at = now() - interval '8 days' where id = %s", (JOB,))
        self.refresh()
        self.assertTrue(self.changes(edited)["reset"])
        self.assertEqual(self.changes(removed)["removed"], [])
        self.execute("update public.jobs set closed_at = null where id = %s", (JOB,))
        self.refresh()
        self.assertEqual([row["id"] for row in self.changes(removed)["jobs"]], [JOB])

    def test_kind_is_published_and_changes_the_fingerprint(self):
        self.insert()
        self.refresh()
        version = self.version()
        self.assertEqual(next(row for row in self.changes(None)["jobs"] if row["id"] == JOB)["kind"], "internship")
        self.execute("update public.jobs set kind = 'new_grad' where id = %s", (JOB,))
        self.refresh()
        self.assertGreater(self.version(), version)
        self.assertEqual([(row["id"], row["kind"]) for row in self.changes(version)["jobs"]], [(JOB, "new_grad")])

    def test_window_and_reopen_boundaries(self):
        self.insert()
        self.execute("update public.jobs set last_seen = now() - interval '46 days' where id = %s", (JOB,))
        self.refresh()
        aged = self.version()
        self.assertNotIn(JOB, [row["id"] for row in self.changes(None)["jobs"]])
        self.execute("update public.jobs set last_seen = %s where id = %s", (self.now, JOB))
        self.refresh()
        self.assertEqual([row["id"] for row in self.changes(aged)["jobs"]], [JOB])
        observed = int((self.now + timedelta(minutes=15)).timestamp() * 1000)
        self.execute("""insert into public.posting_snapshot (id, generated_ms, payload) values (true, 1900000000000, %s)
            on conflict (id) do update set generated_ms = excluded.generated_ms, payload = excluded.payload
        """, (Jsonb({"posting": {}, "simplify": {"updated": observed, "closed": [JOB]}, "vanshb03": {}}),))
        closed = self.version()
        closed_at = datetime.fromtimestamp(observed / 1000, tz=timezone.utc)
        self.execute("update public.jobs set last_seen = %s where id = %s",
                     (closed_at + timedelta(microseconds=100), JOB))
        self.refresh()
        self.assertEqual(self.version(), closed, "the site compares observations at millisecond precision")
        self.execute("update public.jobs set last_seen = %s where id = %s",
                     (closed_at + timedelta(milliseconds=1), JOB))
        self.refresh()
        self.assertGreater(self.version(), closed)
        self.assertGreater(datetime.fromisoformat(self.changes(closed)["jobs"][0]["last_seen"]).timestamp() * 1000, observed)

    def test_concurrent_refreshes_only_publish_one_version_for_one_change(self):
        base = self.version()
        self.insert()

        ready = Barrier(2, timeout=10)

        def refresh() -> None:
            with psycopg.connect(TEST_URL) as conn:
                ready.wait()
                conn.execute("select public.refresh_feed_snapshot()")

        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda _: refresh(), range(2)))
        self.assertEqual(self.version(), base + 1)
        self.assertEqual([row["id"] for row in self.changes(base)["jobs"]], [JOB])

    def test_public_roles_only_have_read_rpcs(self):
        self.insert()
        self.refresh()
        for role in ("anon", "authenticated"):
            with self.conn.transaction():
                self.execute(f"set local role {role}")
                self.version()
                result = self.changes(None)
                row = next(row for row in result["jobs"] if row["id"] == JOB)
                self.assertEqual(set(row), {
                    "id", "identity", "company", "title", "location", "url", "source", "terms",
                    "category", "first_seen", "last_seen", "member_identities", "member_role_labels", "kind",
                })
                for sql in ("select * from public.feed_change_rows", "select * from public.feed_change_state",
                            "select public.refresh_feed_snapshot()", "select public.record_feed_changes()"):
                    with self.assertRaises(psycopg.errors.InsufficientPrivilege), self.conn.transaction():
                        self.execute(sql)
