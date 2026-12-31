"""The website feed must show each job once and hide closed jobs.

These run the real migrations on Postgres (the CI `db` job) and query the feed
the relation used by the public snapshot loader and the top_jobs function
as the anon role. The website filters the public snapshot in memory.
"""
from contextlib import redirect_stderr
from io import StringIO
import json
import os
import re
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit, urlunsplit

import psycopg

import db
import pipeline
import watcher
import workday_results
from job_utils import job_identity

TEST_URL = os.environ.get("TEST_DATABASE_URL", "")
ROOT = Path(__file__).resolve().parents[1]
BOARD_URL = "https://boards.greenhouse.io/acme/jobs/123"
SMARTRECRUITERS_LINKS = (
    ("https://jobs.smartrecruiters.com/AcmeLabs/744000104582860-software-engineering-intern?trid=simplify",
     "smartrecruiters:acmelabs:744000104582860"),
    ("http://SmartRecruiters.com:8080/AcmeLabs/744000104582860/#apply", "smartrecruiters:acmelabs:744000104582860"),
    ("https://careers.smartrecruiters.com/Acme-Labs/000174-data-intern/", "smartrecruiters:acme-labs:000174"),
    ("https://careers.smartrecruiters.com/Acme-Labs/000175-data-intern//", "smartrecruiters:acme-labs:000175"),
    ("https://smartrecruiters.com.evil.test/AcmeLabs/123-engineer", None),
    ("https://jobs.smartrecruiters.com/AcmeLabs/123/extra", None),
    ("https://jobs.smartrecruiters.com/AcmeLabs/123abc/", None),
)


class SmartRecruitersIdentityTests(unittest.TestCase):
    def test_public_links_share_the_board_identity(self):
        for url, expected in SMARTRECRUITERS_LINKS:
            with self.subTest(url=url):
                actual = job_identity({"url": url})
                self.assertEqual(actual if actual.startswith("smartrecruiters:") else None, expected)


def main_feed_relation():
    """Locate the public listing query without confusing it with the company query."""
    source = ROOT / "site/src/lib/public-feed.ts"
    feed = source.read_text(encoding="utf-8")
    match = re.search(r'\.from\("([a-z_]+)"\)\.select\(JOB_COLUMNS\b', feed)
    if not match:
        raise AssertionError(f"could not find the public feed query in {source.name}")
    return match.group(1)


@unittest.skipUnless(TEST_URL, "set TEST_DATABASE_URL to run Postgres tests")
class FeedDedupDatabaseTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {"DATABASE_URL": TEST_URL})
        self.env.start()
        self.addCleanup(self.env.stop)
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("drop schema if exists public cascade")
            conn.execute("create schema public")
            conn.execute("drop schema if exists auth cascade")
            for role in ("anon", "authenticated", "service_role"):
                conn.execute(f"drop role if exists {role}")
            conn.execute((ROOT / "supabase/tests/local_auth_stub.sql").read_bytes())
            for migration in sorted((ROOT / "supabase/migrations").glob("*.sql")):
                conn.execute(migration.read_bytes())
            conn.execute("insert into public.default_top_companies (name) values ('Acme')")

        now = datetime.now(timezone.utc)
        self.feed_seen = now - timedelta(days=2)
        self.board_seen = now - timedelta(days=1)
        base = {"company": "Acme", "title": "SWE Intern", "location": "Remote",
                "terms": ["Summer 2027"], "category": "Software"}
        # The aggregate feed lists the posting first; the direct board picks it up a day later.
        self.feed_copy = {**base, "id": "simplify:abc", "source": "simplify",
                          "url": BOARD_URL + "?utm_source=Simplify&ref=Simplify"}
        # Direct boards carry no season terms; only the aggregate feed knows "Summer 2027".
        self.board_copy = {**base, "id": "greenhouse:acme:123", "url": BOARD_URL, "terms": []}
        other = {**base, "id": "greenhouse:acme:789", "title": "Data Intern",
                 "url": "https://boards.greenhouse.io/acme/jobs/789"}
        closed = {**base, "id": "greenhouse:acme:456", "title": "Closed Intern",
                  "url": "https://boards.greenhouse.io/acme/jobs/456"}
        self.assertEqual(job_identity(self.feed_copy), job_identity(self.board_copy))
        db.upsert_jobs([self.feed_copy], self.feed_seen)
        db.upsert_jobs([self.board_copy, other, closed], self.board_seen)
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (closed["id"],))

    def anon_rows(self, query, params=()):
        db.refresh_feed_snapshot()
        with psycopg.connect(TEST_URL) as conn:
            conn.execute("set role anon")
            return conn.execute(query, params).fetchall()

    def test_cross_kind_exact_match_prefers_internship_without_merging_metadata(self):
        grad = {**self.board_copy, "id": "new_grad:greenhouse:acme:123", "source": "greenhouse",
                "kind": "new_grad", "terms": ["Fall 2027"], "title": "New Grad Software Engineer"}
        db.upsert_jobs([grad], self.board_seen)
        query = "select id, kind, terms, member_identities from public.feed_jobs where identity = %s"
        params = (job_identity(grad),)
        self.assertEqual(self.anon_rows(query, params),
                         [(self.board_copy["id"], "internship", ["Summer 2027"], [job_identity(grad)])])
        with db.connect() as conn:
            conn.execute("update public.jobs set closed_at = now() where identity = %s and kind = 'internship'", params)
        self.assertEqual(self.anon_rows(query, params),
                         [(grad["id"], "new_grad", ["Fall 2027"], [job_identity(grad)])])

    def test_tracker_deduplicates_saved_copies_within_kind_only(self):
        grad = {**self.board_copy, "id": "new_grad:greenhouse:acme:123", "source": "greenhouse",
                "kind": "new_grad"}
        db.upsert_jobs([grad], self.board_seen)
        db.refresh_feed_snapshot()
        viewer = "00000000-0000-4000-8000-000000000313"
        with db.connect() as conn:
            conn.execute("insert into auth.users (id) values (%s)", (viewer,))
            conn.execute("set local role authenticated")
            conn.execute("select set_config('request.jwt.claim.sub', %s, true)", (viewer,))
            for copy, expected in ((self.board_copy, self.board_copy), (grad, grad), (self.feed_copy, self.board_copy)):
                self.assertEqual(conn.execute("select job_id from public.save_job(%s, 'saved')",
                                              (copy["id"],)).fetchone(), (expected["id"],))
            self.assertCountEqual(conn.execute("select job_id from public.user_jobs").fetchall(),
                                  [(self.board_copy["id"],), (grad["id"],)])

    def test_fuzzy_vansh_and_jobright_matches_stay_within_kind(self):
        shared = {"company": "Acme", "title": "Software Engineer", "location": "Seattle, WA"}
        grad = {**shared, "id": "vanshb03_new_grad:fuzzy", "kind": "new_grad",
                "url": "https://go.vansh.nyc/fuzzy"}
        board = {**shared, "id": "ashby:acme:fuzzy", "url": "https://jobs.ashbyhq.com/acme/fuzzy"}
        jobright = {**shared, "id": "jobright:fuzzy", "url": "https://jobright.ai/jobs/info/fuzzy"}
        db.upsert_jobs([grad, board, jobright], self.board_seen)
        rows = self.anon_rows("select id, kind, member_identities from public.feed_jobs where title = 'Software Engineer'")
        self.assertCountEqual(rows, [(grad["id"], "new_grad", [job_identity(grad)]),
                                    (board["id"], "internship", sorted([job_identity(board), job_identity(jobright)]))])
        db.upsert_jobs([{**board, "id": "new_grad:" + board["id"], "source": "ashby", "kind": "new_grad",
                         "url": "https://jobs.ashbyhq.com/acme/new-grad"}], self.board_seen)
        rows = self.anon_rows("select kind, member_identities from public.feed_jobs where title = 'Software Engineer'")
        self.assertCountEqual(rows, [("new_grad", sorted([job_identity(grad), "ashby:acme:new-grad"])),
                                    ("internship", sorted([job_identity(board), job_identity(jobright)]))])

    def test_new_grad_feed_closes_and_reopens_without_touching_internships(self):
        grad = {"id": "simplify_new_grad:closed", "kind": "new_grad", "title": "Software Engineer",
                "url": "https://example.test/new-grad"}
        grad_id = grad["id"]
        source = "simplify_new_grad"
        db.upsert_jobs([grad], self.board_seen)
        db.close_missing_feed_jobs({source: {grad_id}}, self.board_seen + timedelta(minutes=1),
                                   {source: {self.board_copy["id"]}})
        self.assertEqual(self.anon_rows("select closed_at from public.jobs where id = %s", (grad_id,)), [(None,)])
        db.close_missing_feed_jobs({source: set()}, self.board_seen + timedelta(minutes=2), {source: {grad_id}})
        self.assertIsNotNone(self.anon_rows("select closed_at from public.jobs where id = %s", (grad_id,))[0][0])
        self.assertEqual(self.anon_rows("select closed_at from public.jobs where id = %s",
                                        (self.board_copy["id"],)), [(None,)])
        db.upsert_jobs([grad], self.board_seen + timedelta(minutes=3))
        self.assertEqual(self.anon_rows("select closed_at, kind from public.jobs where id = %s", (grad_id,)),
                         [(None, "new_grad")])

    def test_new_grad_board_closes_only_on_its_own_board_observations(self):
        grad = {**self.board_copy, "id": "new_grad:greenhouse:acme:123", "source": "greenhouse",
                "kind": "new_grad"}
        db.upsert_jobs([grad], self.board_seen)
        intern_board, grad_board = "greenhouse:acme", "new_grad:greenhouse:acme"
        query = "select closed_at from public.jobs where id = %s"
        intern_ids = {self.board_copy["id"]}
        for hours in (1, 25):
            db.close_missing_jobs({intern_board}, intern_ids, self.board_seen + timedelta(hours=hours))
        self.assertEqual(self.anon_rows(query, (grad["id"],)), [(None,)])
        for hours in (26, 50):
            db.close_missing_jobs({intern_board, grad_board}, intern_ids, self.board_seen + timedelta(hours=hours))
        self.assertIsNotNone(self.anon_rows(query, (grad["id"],))[0][0])
        self.assertEqual(self.anon_rows(query, (self.board_copy["id"],)), [(None,)])

    def test_short_new_grad_snapshot_cannot_close_even_a_reported_inactive_job(self):
        grad_id = "simplify_new_grad:short-test"
        source = "simplify_new_grad"
        db.upsert_jobs([{"id": grad_id, "kind": "new_grad", "title": "Software Engineer",
                         "url": "https://example.test/short-test"}], self.board_seen)
        complete = {grad_id, *(f"{source}:other-{n}" for n in range(99))}
        db.close_missing_feed_jobs({source: complete}, self.board_seen + timedelta(minutes=1))
        db.close_missing_feed_jobs({source: set()}, self.board_seen + timedelta(minutes=2), {source: {grad_id}})
        self.assertEqual(self.anon_rows("select closed_at from public.jobs where id = %s", (grad_id,)), [(None,)])
        db.close_missing_feed_jobs({source: complete - {grad_id}}, self.board_seen + timedelta(minutes=3),
                                   {source: {grad_id}})
        self.assertIsNotNone(self.anon_rows("select closed_at from public.jobs where id = %s", (grad_id,))[0][0])

    def test_mixed_peak_batch_publishes_all_job_kinds_through_the_change_feed(self):
        with db.connect() as conn:
            conn.execute("""
                insert into public.jobs (id, identity, url, source, company, title, first_seen, last_seen)
                select source || ':peak-' || n, source || ':peak:' || n, 'https://example.test/' || source || '/' || n,
                       source, 'Company ' || n %% 900, 'Software Intern ' || n, %s, %s
                from (values ('simplify', 21247), ('jobright', 1500)) as sources (source, jobs),
                     generate_series(1, jobs) as n
            """, (self.feed_seen, self.feed_seen))
            conn.execute("analyze public.jobs")
        started = time.monotonic()
        db.refresh_feed_snapshot()
        with db.connect() as conn:
            row = conn.execute("select (public.feed_change_head()->>'version')::bigint").fetchone()
        assert row is not None
        version = row[0]
        jobs = [{"id": f"{'simplify' if n < 800 else 'simplify_new_grad'}:new-{n}",
                 "kind": "internship" if n < 800 else "new_grad", "company": "Acme", "title": f"Engineer {n}",
                 "url": f"https://example.test/new/{n}"} for n in range(1100)]
        self.assertEqual(db.upsert_jobs(jobs, self.board_seen), {job["id"] for job in jobs})
        db.refresh_feed_snapshot()
        # Each refresh takes about two seconds. Comparing every pair of jobs takes about a minute.
        self.assertLess(time.monotonic() - started, 25)
        self.assertEqual(self.anon_rows("""
            select job->>'kind', count(*)
            from jsonb_array_elements(public.read_feed_changes(%s)->'jobs') as changes(job)
            group by job->>'kind' order by job->>'kind'
        """, (version,)), [("internship", 800), ("new_grad", 300)])

    def test_oracle_board_outranks_and_hides_simplify_copy(self):
        link = "https://edbz.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX/job/25010550"
        feed = {**self.feed_copy, "id": "simplify:oracle-copy", "url": link}
        board = {**self.board_copy, "id": "oracle:edbz.fa.us2.oraclecloud.com/CX:25010550",
                 "url": link, "title": "Renamed Software Intern"}
        self.assertEqual(job_identity(feed), job_identity(board))
        db.upsert_jobs([feed], self.feed_seen)
        db.upsert_jobs([board], self.board_seen)
        query = "select id, source, terms from public.feed_jobs where identity = %s"
        params = (job_identity(board),)
        self.assertEqual(self.anon_rows(query, params), [(board["id"], "oracle", ["Summer 2027"])])
        with db.connect() as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (board["id"],))
        self.assertEqual(self.anon_rows(query, params), [])

    def test_smartrecruiters_identity_migration_preserves_history_and_old_writers(self):
        from job_utils import canonical_url

        migration = (ROOT / "supabase/migrations/20261228000100_smartrecruiters_identities.sql").read_bytes()
        user_id = "00000000-0000-4000-8000-000000000101"
        def legacy(url: str):
            # The old canonicalizer did not strip a SmartRecruiters posting's slug.
            p = urlsplit(url)
            return "url:" + urlunsplit(p._replace(netloc=p.netloc.lower()))

        links = [(f"simplify:smart-{i}", legacy(url), url) for i, (url, _) in enumerate(SMARTRECRUITERS_LINKS)]
        feed_id, old_identity, feed_url = links[0]
        identity = job_identity({"url": feed_url})
        direct = {**self.board_copy, "id": identity, "url": canonical_url(feed_url), "source": "smartrecruiters"}
        greenhouse = {**self.feed_copy, "id": "simplify:greenhouse-query", "url": feed_url + "&gh_jid=401"}
        db.upsert_jobs([direct, greenhouse], self.board_seen)
        with db.connect() as conn:
            conn.execute("drop trigger normalize_smartrecruiters_job_identity on public.jobs")
            conn.execute("drop trigger normalize_smartrecruiters_dismissal on public.recommendation_dismissals")
            conn.execute("insert into auth.users (id) values (%s)", (user_id,))
            with conn.cursor() as cur:
                cur.executemany("""insert into public.jobs
                    (id, identity, url, source, company, title, location, first_seen, last_seen, closed_at)
                    values (%s, %s, %s, 'simplify', 'Acme', 'SWE Intern', 'Remote', %s, %s, %s)""",
                    [(*link, self.feed_seen, self.board_seen, self.board_seen if i == 2 else None)
                     for i, link in enumerate(links)])
                # Simulate two formerly separate dismissals for the same role.
                cur.executemany("insert into public.recommendation_dismissals values (%s, %s)",
                                [(user_id, old_identity), (user_id, identity), (user_id, links[2][1])])
            conn.execute("""insert into public.user_jobs (user_id, job_id, notes)
                            values (%s, %s, 'Keep my notes')""", (user_id, feed_id))
            conn.execute("select public.refresh_feed_snapshot()")
            self.assertEqual(conn.execute("select count(*) from public.feed_jobs where identity in (%s, %s)",
                                          (old_identity, identity)).fetchone(), (2,))
            # Measure the migration's actual UPDATE with data present, then roll back the measurement.
            update = re.search(rb"(?ms)^update public[.]jobs\b.*?;", migration)
            assert update is not None
            with conn.transaction(force_rollback=True):
                plan = conn.execute(b"explain (analyze, buffers) " + update[0]).fetchall()
                print("\n".join(line for (line,) in plan))
        for _ in range(2):
            with db.connect() as conn:
                conn.execute(migration)
        with db.connect() as conn:
            for i, (job_id, old, url) in enumerate(links):
                with self.subTest(url=url):
                    (sql_identity,), = conn.execute("select public.smartrecruiters_identity_from_legacy(%s)",
                                                 (old,)).fetchall()
                    python_identity = job_identity({"url": url})
                    self.assertEqual(sql_identity, python_identity if python_identity.startswith("smartrecruiters:") else None)
                    self.assertEqual(sql_identity, SMARTRECRUITERS_LINKS[i][1])
                    self.assertEqual(conn.execute("""select identity, first_seen, last_seen, closed_at from public.jobs
                                                    where id = %s""", (job_id,)).fetchone(),
                                     (sql_identity or old, self.feed_seen, self.board_seen,
                                      self.board_seen if i == 2 else None))
            self.assertEqual(conn.execute("select identity from public.jobs where id = %s",
                                          (greenhouse["id"],)).fetchone(), ("greenhouse:401",))
            self.assertEqual(conn.execute("""select member_identities from public.feed_jobs
                                            where identity = %s""", (identity,)).fetchone(), ([identity],))
            self.assertEqual(conn.execute("select notes from public.user_jobs where job_id = %s",
                                          (feed_id,)).fetchone(), ("Keep my notes",))
            self.assertEqual(set(conn.execute("select identity from public.recommendation_dismissals")),
                             {(identity,), (SMARTRECRUITERS_LINKS[2][1],)})
            with patch.object(db, "job_identity", return_value=old_identity):
                # Main's older INSERT ... ON CONFLICT must neither revert an existing
                # row nor introduce a legacy identity on a newly discovered URL.
                old_job = {**self.feed_copy, "id": feed_id, "url": feed_url}
                db.upsert_jobs([old_job, {**old_job, "id": "simplify:old-writer"}],
                               self.board_seen, conn=conn)
            self.assertEqual(conn.execute("select count(*) from public.jobs where identity = %s",
                                          (identity,)).fetchone(), (4,))
            conn.execute("set local role authenticated")
            conn.execute("select set_config('request.jwt.claim.sub', %s, true)", (user_id,))
            conn.execute("""insert into public.recommendation_dismissals values (%s, %s)
                            on conflict do nothing""", (user_id, links[1][1]))
            self.assertEqual(set(conn.execute("select identity from public.recommendation_dismissals")),
                             {(identity,), (SMARTRECRUITERS_LINKS[2][1],)})

    def test_active_old_job_uses_last_seen_and_preserves_first_seen(self):
        old = self.feed_seen - timedelta(days=46)
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set first_seen = %s, last_seen = %s where id = %s", (old, self.board_seen, self.board_copy["id"]))
        rows = self.anon_rows("select first_seen, last_seen from public.feed_jobs where id = %s and last_seen >= now() - interval '45 days'", (self.board_copy["id"],))
        self.assertEqual(rows, [(old, self.board_seen)])

    def test_health_counts_visible_groups_with_recent_activity(self):
        old = self.feed_seen - timedelta(days=46)
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set first_seen = %s where identity = %s",
                         (old, job_identity(self.board_copy)))
        db.refresh_feed_snapshot()
        summary = db.read_data_summary(datetime.now(timezone.utc))
        self.assertEqual(summary["open_jobs"], 2)
        self.assertGreater(summary["database_bytes"], 1_000_000)

    def test_refresh_reports_feed_changes_that_were_not_recorded(self):
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("""create or replace function public.record_feed_changes() returns void
                            language plpgsql as $$ begin raise exception 'broken'; end $$""")
        db.upsert_jobs([{**self.feed_copy, "id": "simplify:new", "url": "https://example.test/new"}], self.board_seen)
        with self.assertRaisesRegex(RuntimeError, "Feed changes"):
            db.refresh_feed_snapshot()
        # The list itself is still refreshed.
        with psycopg.connect(TEST_URL) as conn:
            self.assertEqual(conn.execute("select count(*) from public.feed_jobs where id = 'simplify:new'").fetchone(), (1,))

    def test_laptop_live_refresh_keeps_posts_visible_and_jobright_removable(self):
        now = datetime.now(timezone.utc)
        old, live_at = now - timedelta(days=46), now - timedelta(days=2)
        workday, jobright, unknown = "workday:example/Careers/wd5:/job/A/1", "jobright:ab", "jobright:bc"
        ids = (workday, jobright, unknown)
        db.upsert_jobs([{**self.feed_copy, "id": job_id, "source": job_id.split(":")[0],
                         "url": f"https://example.test/live/{i}", "title": f"Intern {i}"}
                        for i, job_id in enumerate(ids)], old)
        db.close_missing_feed_jobs({"jobright": {"jobright:cd"}}, now - timedelta(days=33))
        db.close_missing_jobs(set(), set(), live_at + timedelta(minutes=5),
                              workday_live_ids={workday}, workday_checked_at=live_at)
        db.close_missing_feed_jobs({}, live_at + timedelta(minutes=5),
                                   jobright_live_ids={jobright}, jobright_checked_at=live_at)
        # An older replay cannot roll back either refresh, even on an incomplete feed.
        db.close_missing_jobs(set(), set(), live_at + timedelta(minutes=10),
                              workday_live_ids={workday}, workday_checked_at=live_at - timedelta(hours=1))
        db.close_missing_feed_jobs({}, live_at + timedelta(minutes=10),
                                   jobright_live_ids={jobright}, jobright_checked_at=live_at - timedelta(hours=1))
        db.close_missing_feed_jobs({"jobright": {"jobright:cd"}}, live_at + timedelta(minutes=35))
        with db.connect() as conn:
            self.assertEqual(dict(conn.execute("select id, last_seen from public.jobs where id = any(%s)", (list(ids),))),
                             {workday: live_at, jobright: live_at, unknown: old})
            self.assertEqual(conn.execute("select id from public.jobright_check_candidates").fetchall(), [(jobright,)])
        rows = self.anon_rows("""select id from public.feed_jobs where id = any(%s)
                                  and last_seen >= %s - interval '45 days'""", (list(ids), now))
        self.assertEqual(set(rows), {(workday,), (jobright,)})
        with db.connect() as conn:
            db.close_confirmed_jobright_jobs({jobright: "removed"}, set(), now, now - timedelta(minutes=5), conn=conn)
        db.close_confirmed_workday_jobs({workday}, set(), now, now - timedelta(minutes=5))
        with db.connect() as conn:
            self.assertEqual(dict(conn.execute("select id, closed_at from public.jobs where id = any(%s)", (list(ids),))),
                             {workday: now - timedelta(minutes=5), jobright: now, unknown: live_at + timedelta(minutes=35)})

    def test_simplify_reopens_an_old_known_listing_after_quarantining_invalid_status(self):
        t0 = datetime.now(timezone.utc) - timedelta(days=9)
        cfg = '{"companies":[],"simplify":{"url":"feed","max_age_days":7},"exclude_locations":["Toronto"]}'
        def listing(job_id, **changes):
            return {"id": job_id, "company_name": "Example", "title": "Software Intern",
                    "url": f"https://example.test/{job_id}", "locations": ["Remote"],
                    "active": True, "date_posted": t0.timestamp(), **changes}
        rows = [listing("returns"), listing("moves")]
        def get(url, **kwargs):
            watcher.SOURCE_HEALTH[url] = {"ok": True}
            return rows
        def saved():
            with db.connect() as conn:
                return {job_id: (closed, seen, location) for job_id, closed, seen, location in
                        conn.execute("""select id, closed_at, last_seen, location from public.jobs
                                        where id in ('simplify:returns', 'simplify:moves', 'simplify:never')""")}
        observed = t0
        with patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=cfg), \
             patch.object(watcher, "WORKDAY_RESULTS_LOADER", None), \
             patch.object(watcher, "get", side_effect=get), \
             patch.object(pipeline.time, "time", side_effect=lambda: observed.timestamp()), \
             patch.object(pipeline, "publish_monitor_health", return_value=True):
            self.assertEqual(pipeline.main(), 0)
            observed = t0 + timedelta(days=8)
            rows[0] = listing("returns", active=False)
            rows[1] = listing("moves", locations=["Toronto"])
            self.assertEqual(pipeline.main(), 0)
            closed = observed
            self.assertEqual(saved(), {"simplify:returns": (closed, t0, "Remote"),
                                       "simplify:moves": (None, t0, "Remote")})
            observed += timedelta(hours=1)
            rows[0] = listing("returns", active="false")
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(saved()["simplify:returns"], (closed, t0, "Remote"))
            self.assertFalse(pipeline.state_db.load_health()["sources"]["feed"]["ok"])
            observed += timedelta(hours=1)
            rows[0] = listing("returns")
            rows.append(listing("never"))
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(saved(), {"simplify:returns": (None, observed, "Remote"),
                                       "simplify:moves": (None, t0, "Remote")})

    def test_vansh_backfill_includes_relisted_old_open_jobs_and_recent_closed_copies(self):
        now = datetime.now(timezone.utc)
        old, recent = now - timedelta(days=46), now - timedelta(days=2)
        jobs = {name: {**self.feed_copy, "id": f"vanshb03:{name}", "source": "vanshb03",
                       "url": f"https://go.vansh.nyc/{name}"}
                for name in ("relisted", "inactive", "recent_closed", "old_closed")}
        db.upsert_jobs([jobs[name] for name in ("relisted", "inactive", "old_closed")], old)
        db.upsert_jobs([jobs[name] for name in ("relisted", "recent_closed", "old_closed")], recent)
        with db.connect() as conn:
            conn.execute("update public.jobs set closed_at = %s where id = any(%s)",
                         (now, [jobs[name]["id"] for name in ("recent_closed", "old_closed")]))
        self.assertEqual({job["id"] for job in db.load_unresolved_vansh_jobs(now)},
                         {"vanshb03:relisted", "vanshb03:recent_closed"})

    def test_workday_link_removal_holds_the_matching_row_from_application_time(self):
        checked_at = datetime.now(timezone.utc) - timedelta(minutes=5)
        applied = observed = checked_at + timedelta(minutes=5)
        feed_closed_at = checked_at + timedelta(minutes=2)
        url = 'https://acme.wd12.myworkdayjobs.com/Acme/job/New-York/Intern_R123'
        corrected_url = url + '_New'
        dead, live, unknown, copy = 'vanshb03:dead', 'vanshb03:live', 'vanshb03:unknown', 'simplify:copy'
        already_closed, corrected = 'vanshb03:closed-by-feed', 'vanshb03:corrected'
        ids = [dead, live, unknown, copy, already_closed, corrected]
        jobs = [{**self.feed_copy, 'id': job_id, 'source': job_id.split(':')[0], 'url': url}
                for job_id in ids]
        db.upsert_jobs(jobs, checked_at - timedelta(days=1))
        # The feed updates a URL and closes another row after the laptop reads its candidates.
        jobs[-1]['url'] = corrected_url
        db.upsert_jobs(jobs, observed - timedelta(minutes=1))
        with db.connect() as conn:
            conn.execute('update public.jobs set closed_at = %s where id = %s', (feed_closed_at, already_closed))
        config = {'companies': [], 'workday_source': 'laptop', 'workday_link_checks': True,
                  'vanshb03': {'enabled': True}, 'simplify': {'enabled': False}, 'jobright': {'enabled': False}}
        data = {'schema': 1, 'fetched_at': checked_at.isoformat(), 'boards': {},
                'link_checks': {job_id: {'url': url, 'status': status} for job_id, status in
                                ((dead, 'removed'), (live, 'live'), (unknown, 'unknown'),
                                 (already_closed, 'removed'), (corrected, 'removed'))}}

        def feed(cfg):
            watcher.SOURCE_HEALTH[watcher.VANSHB03_URL] = {'ok': True}
            # Keep the externally corrected URL out of this run's upserts, so
            # the stale removal has to be rejected by the stored-URL comparison.
            return watcher.FeedJobs((job for job in jobs if job['id'] not in (copy, corrected)),
                                    present_ids=set(ids) - {copy})

        def saved():
            with db.connect() as conn:
                return {job_id: (closed_at, removed_at) for job_id, closed_at, removed_at in conn.execute(
                    'select id, closed_at, workday_link_removed_at from public.jobs where id = any(%s)', (ids,))}

        opened = dict.fromkeys(ids, (None, None))
        held = {**opened, dead: (applied, applied), already_closed: (feed_closed_at, applied)}

        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', side_effect=lambda: json.dumps(config)), \
             patch.object(pipeline.time, 'time', side_effect=lambda: observed.timestamp()), \
             patch.object(watcher, 'fetch_vanshb03', side_effect=feed), \
             patch.object(workday_results, 'read_results_db',
                          side_effect=lambda url, boards, **kw: workday_results.check_fresh(
                              data, boards, now=observed)) as read:
            self.assertEqual(pipeline.main(), 0)
            read.assert_called_once()
            self.assertEqual(saved(), held)
            with db.connect() as conn:
                self.assertEqual(conn.execute('select url from public.jobs where id = %s', (corrected,)).fetchone(),
                                 (corrected_url,))

            observed += timedelta(minutes=1)
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(saved(), held)

            observed = applied + timedelta(days=14, minutes=-1)
            data['fetched_at'] = observed.isoformat()
            data['link_checks'] = {}
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(saved(), held)

            observed = applied + timedelta(days=14)
            data.pop('link_checks')
            data['fetched_at'] = observed.isoformat()
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(saved(), opened)

            observed += timedelta(minutes=1)
            data['fetched_at'] = observed.isoformat()
            data['link_checks'] = {dead: {'url': url, 'status': 'removed'}}
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(saved(), {**opened, dead: (observed, observed)})

    def test_a_dead_link_stops_holding_a_job_closed_once_fixed_or_switched_off(self):
        now = datetime.now(timezone.utc) + timedelta(hours=2)
        dead = 'https://acme.wd1.myworkdayjobs.com/site/job/dead_1'
        fixed = 'https://acme.wd1.myworkdayjobs.com/site/job/fixed_2'

        def closed_after(url, checks_on):
            job = {**self.feed_copy, 'id': 'vanshb03:hold', 'source': 'vanshb03', 'url': dead}
            with db.connect() as conn:
                conn.execute("delete from public.jobs where id = 'vanshb03:hold'")
                db.upsert_jobs([job], now - timedelta(days=1), conn=conn)
                db._close_confirmed_workday_links({'vanshb03:hold': dead}, now, conn)
                db.upsert_jobs([{**job, 'url': url}], now + timedelta(days=1), conn=conn, workday_link_checks=checks_on)
                row = conn.execute("""select closed_at is not null, workday_link_removed_at is not null
                                      from public.jobs where id = 'vanshb03:hold'""").fetchone()
            return row

        self.assertEqual(closed_after(dead, True), (True, True))
        self.assertEqual(closed_after('https://go.vansh.nyc/abc', True), (False, False))  # a new, unresolved link
        self.assertEqual(closed_after(fixed, True), (False, False))
        self.assertEqual(closed_after(dead, False), (False, False))

    def test_malformed_board_row_does_not_sweep_open_jobs_or_block_good_upserts(self):
        now = datetime.now(timezone.utc) + timedelta(hours=2)
        source = "greenhouse:acme"
        missing = self.board_copy["id"]
        db.close_missing_jobs({source}, {source + ":789"}, now - timedelta(hours=25))
        config = '{"simplify":{"enabled":false},"companies":[{"name":"Acme","ats":"greenhouse","board":"acme"}]}'
        rows = {"jobs": [{"id": "new", "title": "Software Intern"},
                         {"id": "bad\0id", "title": "Software Intern"},
                         {"id": 123, "title": 42}]}
        def get(url, **kwargs):
            watcher.SOURCE_HEALTH[url] = {"ok": True}
            return rows
        with patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=config), \
             patch.object(watcher, "get", side_effect=get), \
             patch.object(pipeline, "publish_monitor_health", return_value=True), \
             patch.object(pipeline.time, "time", return_value=now.timestamp()):
            self.assertEqual(pipeline.main(), 0)
        with db.connect() as conn:
            self.assertEqual(dict(conn.execute("select id, closed_at from public.jobs where id = any(%s)",
                                               ([missing, source + ":new"],))),
                             {missing: None, source + ":new": None})

    def test_feed_presence_refreshes_only_eligible_open_rows(self):
        old = self.feed_seen - timedelta(days=46)
        ids = ('present', 'excluded', 'missing', 'recent', 'closed')
        jobs = [{**self.feed_copy, 'id': f'jobright:{name}', 'source': 'jobright'} for name in ids]
        db.upsert_jobs(jobs, old)
        with db.connect() as conn:
            conn.execute("update public.jobs set last_seen = %s where id = 'jobright:recent'", (self.feed_seen - timedelta(minutes=30),))
            conn.execute("update public.jobs set closed_at = %s where id = 'jobright:closed'", (old,))
        db.close_missing_feed_jobs({'jobright': {'jobright:present', 'jobright:excluded', 'jobright:recent', 'jobright:closed'}},
                                   self.feed_seen, title_excluded_ids={'jobright': {'jobright:excluded'}})
        with db.connect() as conn:
            rows = dict(conn.execute("select id, last_seen from public.jobs where source = 'jobright'"))
        self.assertEqual(rows['jobright:present'], self.feed_seen)
        self.assertEqual(rows['jobright:recent'], self.feed_seen - timedelta(minutes=30))
        for name in ('excluded', 'missing', 'closed'):
            self.assertEqual(rows[f'jobright:{name}'], old)

    def test_failed_replacement_rolls_back_feed_closure_and_checkpoint(self):
        old = {**self.feed_copy, "id": "jobright:old", "source": "jobright", "url": "https://jobs.example/old"}
        replacement = {**old, "id": "jobright:replacement", "url": "https://jobs.example/new"}
        present = {"jobright": {replacement["id"]}}
        db.upsert_jobs([old], self.feed_seen)
        db.close_missing_feed_jobs(present, self.feed_seen, jobright_missing_grace_days=1)
        db.refresh_feed_snapshot()
        with db.connect() as conn:
            checkpoint = conn.execute("""select value, updated_at from public.state_docs
                                         where name = 'missing-feed:jobright'""").fetchall()[0]
            self.assertEqual(checkpoint[0]["missing"], {old["id"]: self.feed_seen.timestamp()})
            conn.execute("""alter table public.jobs add constraint reject_replacement
                            check (id <> 'jobright:replacement')""")

        scan = watcher.DiscoveredJobs([replacement], {}, feed_present_ids=present)
        with patch.object(pipeline.CONFIG_PATH.__class__, "read_text",
                          return_value='{"companies":[],"jobright":{"missing_grace_days":1}}'), \
             patch.object(pipeline, "validate_config"), patch.object(watcher, "discover", return_value=scan), \
             patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(pipeline.time, "time", return_value=self.board_seen.timestamp() + 1), \
             patch.object(db, "refresh_feed_snapshot", wraps=db.refresh_feed_snapshot) as refresh, \
             redirect_stderr(StringIO()) as stderr:
            self.assertEqual(pipeline.main(), 1)
        self.assertIn("reject_replacement", stderr.getvalue())
        refresh.assert_called_once_with()

        with db.connect() as conn:
            self.assertEqual(conn.execute("select id, closed_at from public.jobs where source = 'jobright'").fetchall(),
                             [(old["id"], None)])
            self.assertEqual(conn.execute("""select value, updated_at from public.state_docs
                                             where name = 'missing-feed:jobright'""").fetchone(), checkpoint)
            self.assertEqual(conn.execute("select id from public.feed_jobs where source = 'jobright'").fetchall(),
                             [(old["id"],)])

    def test_jobright_closure_sql_error_preserves_upserts(self):
        job = {**self.feed_copy, 'id': 'jobright:new', 'source': 'jobright'}
        scan = watcher.DiscoveredJobs([job], {}, feed_present_ids={'jobright': {job['id']}})
        scan.jobright_checks = {'jobright:old': 'removed'}
        scan.workday_checked_at = datetime.now(timezone.utc)

        def fail_in_sql(*args, conn, **kwargs):
            conn.execute('select 1 / 0')

        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value='{"companies":[]}'), \
             patch.object(pipeline, 'validate_config'), patch.object(watcher, 'discover', return_value=scan), \
             patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(db, 'close_confirmed_jobright_jobs', side_effect=fail_in_sql), \
             redirect_stderr(StringIO()):
            self.assertEqual(pipeline.main(), 0)
        with db.connect() as conn:
            self.assertEqual(conn.execute('select id from public.jobs where id = %s', (job['id'],)).fetchone(),
                             (job['id'],))

    def test_jobright_handoff_closes_only_removed_without_newer_sightings(self):
        removed, live, unknown, present, newer = [f'jobright:{i}' for i in range(5)]
        ids = [removed, live, unknown, present, newer]
        db.upsert_jobs([{**self.feed_copy, 'id': job_id, 'source': 'jobright'} for job_id in ids],
                       self.feed_seen)
        checked_at = datetime.now(timezone.utc) - timedelta(minutes=10)
        missing_since = (checked_at - timedelta(days=1)).timestamp()
        with db.connect() as conn:
            conn.execute('update public.jobs set last_seen = now() where id = %s', (newer,))
            conn.execute("""insert into public.state_docs (name, kind, value)
                            values ('missing-feed:jobright', 'value', %s)""",
                         (db.Jsonb({'missing': dict.fromkeys(ids, missing_since)}),))
        config = '{"companies":[],"workday_source":"laptop","jobright":{"enabled":true,"repos":["Test"]},"simplify":{"enabled":false}}'
        data = {'schema': 1, 'fetched_at': checked_at.isoformat(), 'boards': {},
                'jobright_checks': {removed: 'removed', live: 'live', unknown: 'unknown',
                                    present: 'removed', newer: 'removed'}}

        def feed(cfg):
            watcher.SOURCE_HEALTH['https://raw.githubusercontent.com/jobright-ai/Test/master/README.md'] = {'ok': complete}
            return watcher.FeedJobs(present_ids={present} if complete else None)

        self.addCleanup(setattr, watcher, 'WORKDAY_RESULTS_LOADER', watcher.WORKDAY_RESULTS_LOADER)
        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=config), \
             patch.dict(watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(watcher, 'fetch_jobright', side_effect=feed), \
             patch.object(db, 'close_confirmed_jobright_jobs', wraps=db.close_confirmed_jobright_jobs) as close, \
             patch.object(workday_results, 'read_results_db',
                          side_effect=lambda url, boards: workday_results.check_fresh(data, boards)):
            complete = False
            self.assertEqual(pipeline.main(), 0)
            close.assert_not_called()
            with db.connect() as conn:
                self.assertEqual(dict(conn.execute("select id, closed_at from public.jobs where source = 'jobright'")),
                                 dict.fromkeys(ids))
            complete = True
            self.assertEqual(pipeline.main(), 0)
            self.assertEqual(close.call_args.args[3], checked_at)
        with db.connect() as conn:
            rows = dict(conn.execute("select id, closed_at from public.jobs where source = 'jobright'"))
            (checkpoint,), = conn.execute("""select value from public.state_docs
                                          where name = 'missing-feed:jobright'""").fetchall()
        self.assertIsNotNone(rows.pop(removed))
        self.assertEqual(rows, dict.fromkeys([live, unknown, present, newer]))
        self.assertNotIn(present, checkpoint['missing'])

    def test_jobright_detail_closure_requires_a_day_old_checkpoint_entry(self):
        absent, recent, qualifying = 'jobright:ab', 'jobright:bc', 'jobright:cd'
        ids = [absent, recent, qualifying]
        db.upsert_jobs([{**self.feed_copy, 'id': job_id, 'source': 'jobright'} for job_id in ids],
                       self.feed_seen)
        now = datetime.now(timezone.utc)
        with db.connect() as conn:
            conn.execute("""insert into public.state_docs (name, kind, value)
                            values ('missing-feed:jobright', 'value', %s)""",
                         (db.Jsonb({'missing': {
                             recent: (now - timedelta(hours=23)).timestamp(),
                             qualifying: (now - timedelta(hours=24)).timestamp(),
                         }}),))
            db.close_confirmed_jobright_jobs(dict.fromkeys(ids, 'removed'), set(), now,
                                             now - timedelta(minutes=10), conn=conn)
            rows = dict(conn.execute("select id, closed_at from public.jobs where source = 'jobright'"))
        self.assertEqual(rows, {absent: None, recent: None, qualifying: now})

    def test_live_jobright_check_restarts_the_absence_timer(self):
        job_id, present = 'jobright:ab', 'jobright:bc'
        now = datetime.now(timezone.utc)
        old, checked_at = now - timedelta(days=31), now - timedelta(minutes=20)
        db.upsert_jobs([{**self.feed_copy, 'id': i, 'source': 'jobright'} for i in (job_id, present)], old)
        with db.connect() as conn:
            conn.execute("""insert into public.state_docs (name, kind, value)
                            values ('missing-feed:jobright', 'value', %s)""",
                         (db.Jsonb({'missing': {job_id: old.timestamp()}}),))
        def closed():
            with db.connect() as conn:
                return conn.execute("select closed_at from public.jobs where id = %s", (job_id,)).fetchall()[0][0]
        feed = {'jobright': {present}}
        db.close_missing_feed_jobs(feed, now, jobright_live_ids={job_id}, jobright_checked_at=checked_at)
        # The next laptop run checks other jobs, so this one has no fresh result.
        db.close_missing_feed_jobs(feed, now + timedelta(minutes=30))
        self.assertIsNone(closed())
        db.close_missing_feed_jobs(feed, checked_at + timedelta(days=30, seconds=-1))
        self.assertIsNone(closed())
        db.close_missing_feed_jobs(feed, checked_at + timedelta(days=30))
        self.assertIsNotNone(closed())

    def test_fresh_live_jobright_check_prevents_thirty_day_closure(self):
        live, unknown, missing, present = (f'jobright:{i}' for i in range(4))
        old = self.feed_seen - timedelta(days=31)
        db.upsert_jobs([{**self.feed_copy, 'id': job_id, 'source': 'jobright'}
                        for job_id in (live, unknown, missing, present)], old)
        with db.connect() as conn:
            conn.execute("""insert into public.state_docs (name, kind, value)
                            values ('missing-feed:jobright', 'value', %s)""",
                         (db.Jsonb({'missing': dict.fromkeys((live, unknown, missing), old.timestamp())}),))
        cfg = '{"companies":[],"workday_source":"laptop","jobright":{"enabled":true,"repos":["Test"]},"simplify":{"enabled":false}}'
        data = {'schema': 1, 'fetched_at': datetime.now(timezone.utc).isoformat(),
                'boards': {}, 'jobright_checks': {live: 'live', unknown: 'unknown'}}
        def feed(cfg):
            watcher.SOURCE_HEALTH['https://raw.githubusercontent.com/jobright-ai/Test/master/README.md'] = {'ok': True}
            return watcher.FeedJobs(present_ids={present})

        self.addCleanup(setattr, watcher, 'WORKDAY_RESULTS_LOADER', watcher.WORKDAY_RESULTS_LOADER)
        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=cfg), \
             patch.object(watcher, 'fetch_jobright', side_effect=feed), \
             patch.object(workday_results, 'read_results_db',
                          side_effect=lambda url, boards: workday_results.check_fresh(data, boards)):
            self.assertEqual(pipeline.main(), 0)
        with db.connect() as conn:
            closed = {row[0] for row in conn.execute(
                "select id from public.jobs where source = 'jobright' and closed_at is not null")}
        self.assertEqual(closed, {unknown, missing})

    def test_expired_board_does_not_match_shortlink(self):
        for closed in (False, True):
            with self.subTest(closed=closed):
                with psycopg.connect(TEST_URL, autocommit=True) as conn:
                    conn.execute("delete from public.jobs where id = %s", (self.feed_copy["id"],))
                    conn.execute("update public.jobs set first_seen = %s, last_seen = %s, closed_at = %s where id = %s", (self.feed_seen - timedelta(days=60), self.feed_seen - timedelta(days=45), self.feed_seen - timedelta(days=40) if closed else None, self.board_copy["id"]))
                vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03", "url": "https://go.vansh.nyc/1Im"}
                db.upsert_jobs([vansh], self.feed_seen)
                rows = self.anon_rows("select id, first_seen, member_identities from public.feed_jobs where title = 'SWE Intern'")
                short = next(row for row in rows if row[0] == vansh["id"])
                self.assertEqual(short[1:], (self.feed_seen, [job_identity(vansh)]))
                self.assertEqual(len(rows), 1 if closed else 2)

    def test_fuzzy_last_seen_ignores_closed_copies(self):
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03", "url": "https://go.vansh.nyc/1Im"}
        db.upsert_jobs([vansh], self.board_seen + timedelta(hours=1))
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now(), last_seen = now() where id = %s", (self.feed_copy["id"],))
        rows = self.anon_rows("select last_seen from public.feed_jobs where id = %s", (self.board_copy["id"],))
        self.assertEqual(rows, [(self.board_seen + timedelta(hours=1),)])

    def test_expired_candidate_does_not_make_live_match_ambiguous(self):
        expired = {**self.board_copy, "id": "greenhouse:acme:124", "url": "https://boards.greenhouse.io/acme/jobs/124"}
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03", "url": "https://go.vansh.nyc/1Im"}
        db.upsert_jobs([expired], self.feed_seen - timedelta(days=45))
        db.upsert_jobs([vansh], self.feed_seen)
        rows = self.anon_rows("select id, member_identities from public.feed_jobs where title = 'SWE Intern'")
        board = next(row for row in rows if row[0] == self.board_copy["id"])
        self.assertIn(job_identity(vansh), board[1])
        self.assertEqual(len(rows), 2)

    def test_matched_members_include_shortlink(self):
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03", "url": "https://go.vansh.nyc/1Im"}
        db.upsert_jobs([vansh], self.feed_seen)
        rows = self.anon_rows("select identity, member_identities from public.feed_jobs where id = %s", (self.board_copy["id"],))
        self.assertEqual(set(rows[0][1]), {job_identity(vansh), job_identity(self.board_copy)})

    def test_feed_plan_has_no_per_row_job_or_cte_aggregate_subplans(self):
        # No timing threshold: CI hardware varies. A correlated scan over jobs
        # or a materialized CTE repeats work for every output row (quadratic).
        # The small per-row unnest of season terms is intentionally allowed.
        plan = self.anon_rows(
            "explain (format json) select * from public.feed_jobs "
            "order by first_seen desc limit 50")[0][0][0]["Plan"]

        def nodes(node):
            yield node
            for child in node.get("Plans", []):
                yield from nodes(child)

        rescans = [node for node in nodes(plan)
                   if node.get("Parent Relationship") == "SubPlan"
                   and any(child.get("Node Type") == "CTE Scan"
                           or child.get("Relation Name") == "jobs"
                           for child in nodes(node))]
        self.assertEqual(rescans, [], "aggregate job/CTE data once, not per output row")

    def test_tracker_history_survives_switch_to_direct_board(self):
        viewer = "00000000-0000-0000-0000-00000000000a"
        other = "00000000-0000-0000-0000-00000000000b"
        original = self.feed_copy["id"]
        db.refresh_feed_snapshot()
        with psycopg.connect(TEST_URL) as conn:
            conn.execute("insert into auth.users (id, email) values (%s, 'a@example.test'), (%s, 'b@example.test')",
                         (viewer, other))
            conn.execute("insert into public.user_jobs (user_id, job_id, notes) values (%s, %s, 'follow up'), (%s, %s, 'private')",
                         (viewer, original, other, self.board_copy["id"]))
            conn.execute("set role authenticated")
            conn.execute("select set_config('request.jwt.claim.sub', %s, true)", (viewer,))
            matches = conn.execute("""
                select f.id, u.job_id from public.feed_jobs f
                join public.jobs j on j.identity = f.identity
                join public.user_jobs u on u.job_id = j.id
                where f.id = %s
            """, (self.board_copy["id"],)).fetchall()
            self.assertEqual(matches, [(self.board_copy["id"], original)])
            conn.execute("update public.user_jobs set status = 'applied' where job_id = %s and status = 'saved'",
                         (matches[0][1],))
            self.assertEqual(conn.execute("select job_id, status, notes from public.user_jobs").fetchall(),
                             [(original, "applied", "follow up")])
            events = conn.execute("select status from public.user_job_events where job_id = %s order by id",
                                  (original,)).fetchall()
            self.assertEqual(events, [("saved",), ("applied",)])

    def test_main_feed_shows_each_job_once_and_hides_closed(self):
        relation = main_feed_relation()
        rows = self.anon_rows(
            f"select id, first_seen from public.{relation} "
            "where first_seen >= now() - interval '45 days' order by first_seen desc, id")
        self.assertEqual(sorted(r[0] for r in rows), ["greenhouse:acme:123", "greenhouse:acme:789"])
        # The direct board row is shown (canonical apply link), dated when the job was first seen anywhere.
        first_seen = dict(rows)["greenhouse:acme:123"]
        self.assertEqual(first_seen, self.feed_seen)

    def test_top_feed_shows_each_job_once_and_hides_closed(self):
        rows = self.anon_rows("select id, total_count from public.top_jobs(45, 24, 0, null, null, null, null)")
        self.assertEqual(sorted(r[0] for r in rows), ["greenhouse:acme:123", "greenhouse:acme:789"])
        self.assertEqual({r[1] for r in rows}, {2})

    def test_shown_row_keeps_terms_from_every_copy(self):
        relation = main_feed_relation()
        rows = self.anon_rows(
            f"select id from public.{relation} where terms @> array['Summer 2027']::text[] order by id")
        self.assertEqual([r[0] for r in rows], ["greenhouse:acme:123", "greenhouse:acme:789"])
        rows = self.anon_rows(
            "select id, terms from public.top_jobs(45, 24, 0, null, 'Summer 2027', null, null) order by id")
        self.assertEqual(rows, [("greenhouse:acme:123", ["Summer 2027"]), ("greenhouse:acme:789", ["Summer 2027"])])

    def test_closed_feed_copy_does_not_hide_open_board_copy(self):
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (self.feed_copy["id"],))
        relation = main_feed_relation()
        rows = self.anon_rows(f"select id, first_seen from public.{relation}")
        self.assertEqual(sorted(r[0] for r in rows), ["greenhouse:acme:123", "greenhouse:acme:789"])
        self.assertEqual(dict(rows)[self.board_copy["id"]], self.feed_seen)
        rows = self.anon_rows("select id, first_seen from public.top_jobs(45, 24, 0, null, null, null, null)")
        self.assertEqual(dict(rows)[self.board_copy["id"]], self.feed_seen)
        self.assertEqual(sorted(r[0] for r in rows), ["greenhouse:acme:123", "greenhouse:acme:789"])

    def test_resolved_shortlink_uses_exact_identity_despite_different_metadata(self):
        from shortlinks import resolve_jobs
        from unittest.mock import Mock
        vansh = {**self.feed_copy, "id": "vanshb03:resolved", "source": "vanshb03",
                 "url": "https://go.vansh.nyc/1Im", "title": "Software Engineering Intern, AI",
                 "location": "Remote, USA", "terms": ["Fall 2027"]}
        db.upsert_jobs([vansh], self.feed_seen - timedelta(days=1))
        original = {vansh["id"]: vansh["url"]}
        with patch("shortlinks.requests.head", return_value=Mock(status_code=302, headers={"Location": BOARD_URL})), \
             patch("net_safety.is_public_url", return_value=True):
            resolve_jobs([vansh], {})
        db.update_resolved_job_urls([vansh], original)
        rows = self.anon_rows(f"select id, terms, first_seen from public.{main_feed_relation()} where identity = 'greenhouse:123'")
        self.assertEqual(rows, [(self.board_copy["id"], ["Fall 2027", "Summer 2027"], self.feed_seen - timedelta(days=1))])
        with psycopg.connect(TEST_URL) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (self.board_copy["id"],))
        self.assertEqual(self.anon_rows(f"select id from public.{main_feed_relation()} where identity = 'greenhouse:123'"), [])

    def test_vansh_shortlink_merges_with_board_and_preserves_terms(self):
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03",
                 "url": "https://go.vansh.nyc/1Im", "terms": ["Fall 2027", "Summer 2027"]}
        db.upsert_jobs([vansh], self.feed_seen - timedelta(days=1))
        relation = main_feed_relation()
        rows = self.anon_rows(f"select id, url, terms, first_seen from public.{relation} where title = 'SWE Intern'")
        self.assertEqual(rows, [(self.board_copy["id"], BOARD_URL,
                                 ["Fall 2027", "Summer 2027"], self.feed_seen - timedelta(days=1))])
        rows = self.anon_rows("select id, terms, total_count from public.top_jobs(45, 24, 0, null, 'Fall 2027', null, null)")
        self.assertEqual(rows, [(self.board_copy["id"], ["Fall 2027", "Summer 2027"], 1)])

    def test_ambiguous_shortlink_does_not_merge_distinct_board_ids(self):
        second = {**self.board_copy, "id": "greenhouse:acme:124",
                  "url": "https://boards.greenhouse.io/acme/jobs/124"}
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03",
                 "url": "https://go.vansh.nyc/1Im"}
        db.upsert_jobs([second, vansh], self.board_seen)
        relation = main_feed_relation()
        rows = self.anon_rows(f"select id from public.{relation} where title = 'SWE Intern'")
        self.assertEqual(sorted(r[0] for r in rows),
                         ["greenhouse:acme:123", "greenhouse:acme:124", "vanshb03:short"])

    def test_incompatible_seasons_are_not_merged(self):
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03",
                 "url": "https://go.vansh.nyc/1Im", "terms": ["Fall 2027"]}
        db.upsert_jobs([vansh], self.feed_seen)
        rows = self.anon_rows(f"select id from public.{main_feed_relation()} where title = 'SWE Intern'")
        self.assertEqual(sorted(r[0] for r in rows), ["greenhouse:acme:123", "vanshb03:short"])

    def test_vansh_can_match_a_simplify_only_identity(self):
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("delete from public.jobs where id = %s", (self.board_copy["id"],))
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03",
                 "url": "https://go.vansh.nyc/1Im"}
        db.upsert_jobs([vansh], self.feed_seen)
        rows = self.anon_rows(f"select id from public.{main_feed_relation()} where title = 'SWE Intern'")
        self.assertEqual(rows, [(self.feed_copy["id"],)])

    def test_multiple_shortlinks_do_not_collapse_an_ambiguous_match(self):
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03",
                 "url": "https://go.vansh.nyc/1Im"}
        another = {**vansh, "id": "vanshb03:other", "url": "https://go.vansh.nyc/2Im"}
        db.upsert_jobs([vansh, another], self.feed_seen)
        rows = self.anon_rows(f"select id from public.{main_feed_relation()} where title = 'SWE Intern'")
        self.assertEqual(sorted(r[0] for r in rows),
                         ["greenhouse:acme:123", "vanshb03:other", "vanshb03:short"])

    def test_jobright_matches_only_when_each_side_has_a_single_candidate(self):
        board = {**self.board_copy, "location": "Seattle, WA"}
        jobright = {**board, "id": "jobright:acme-1", "source": "jobright",
                    "url": "https://jobright.ai/jobs/info/acme-1", "title": "Internship SWE"}
        second_board = {**board, "id": "greenhouse:acme:124",
                        "url": "https://boards.greenhouse.io/acme/jobs/124"}
        second_jobright = {**jobright, "id": "jobright:acme-2",
                           "url": "https://jobright.ai/jobs/info/acme-2"}
        db.upsert_jobs([board, jobright, second_board], self.board_seen)
        query = "select id from public.feed_jobs where location = 'Seattle, WA' order by id"
        self.assertEqual(self.anon_rows(query),
                         [(board["id"],), (second_board["id"],), (jobright["id"],)])
        with db.connect() as conn:
            conn.execute("delete from public.jobs where id = %s", (second_board["id"],))
        self.assertEqual(self.anon_rows(query), [(board["id"],)])
        db.upsert_jobs([second_jobright], self.board_seen)
        self.assertEqual(self.anon_rows(query),
                         [(board["id"],), (jobright["id"],), (second_jobright["id"],)])

    def test_jobright_lifecycle_preserves_vansh_members_and_board_closure(self):
        board = {**self.board_copy, "location": "Seattle, WA"}
        # Update both exact copies to keep the fixture independent of which one is open.
        feed = {**self.feed_copy, "location": board["location"]}
        vansh = {**feed, "id": "vanshb03:jr-fixture", "source": "vanshb03",
                 "url": "https://go.vansh.nyc/jr-fixture"}
        jobright = {**feed, "id": "jobright:acme", "source": "jobright",
                    "url": "https://jobright.ai/jobs/info/acme", "title": "Internship SWE"}
        db.upsert_jobs([jobright], self.feed_seen - timedelta(days=1))
        db.upsert_jobs([vansh], self.feed_seen)
        db.upsert_jobs([board, feed], self.board_seen)
        query = """select id, first_seen, member_identities from public.feed_jobs
                    where location = 'Seattle, WA'"""
        expected = [(board["id"], self.feed_seen - timedelta(days=1),
                     sorted(job_identity(copy) for copy in (jobright, board, vansh)))]
        self.assertEqual(self.anon_rows(query), expected)

        for viewer, first, second in (
            ("00000000-0000-0000-0000-000000000311", jobright, board),
            ("00000000-0000-0000-0000-000000000312", board, jobright),
        ):
            with db.connect() as conn:
                conn.execute("insert into auth.users (id) values (%s)", (viewer,))
                conn.execute("set local role authenticated")
                conn.execute("select set_config('request.jwt.claim.sub', %s, true)", (viewer,))
                for copy in (first, second):
                    self.assertEqual(conn.execute("select job_id from public.save_job(%s, 'saved')",
                                                  (copy["id"],)).fetchone(), (first["id"],))

        for copy, closed_rows in ((jobright, expected), (board, [])):
            with db.connect() as conn:
                conn.execute("update public.jobs set closed_at = now() where id = %s", (copy["id"],))
            self.assertEqual(self.anon_rows(query), closed_rows)
            db.upsert_jobs([copy], datetime.now(timezone.utc) + timedelta(seconds=1))
            self.assertEqual(self.anon_rows(query), expected)

    def test_jobright_takes_over_when_the_only_other_feed_closes(self):
        feed = {**self.feed_copy, "id": "simplify:jr-fixture", "location": "Seattle, WA",
                "url": "https://example.test/jr-fixture"}
        jobright = {**feed, "id": "jobright:jr-fixture", "source": "jobright",
                    "url": "https://jobright.ai/jobs/info/jr-fixture"}
        db.upsert_jobs([feed], self.feed_seen)
        db.upsert_jobs([jobright], self.board_seen)
        query = "select id, first_seen, member_identities from public.feed_jobs where location = 'Seattle, WA'"
        members = sorted([job_identity(feed), job_identity(jobright)])
        self.assertEqual(self.anon_rows(query), [(feed["id"], self.feed_seen, members)])
        with db.connect() as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (feed["id"],))
        self.assertEqual(self.anon_rows(query), [(jobright["id"], self.feed_seen, members)])
        db.upsert_jobs([feed], datetime.now(timezone.utc) + timedelta(seconds=1))
        self.assertEqual(self.anon_rows(query), [(feed["id"], self.feed_seen, members)])

    def test_job_closed_on_its_board_is_hidden_even_if_a_feed_still_lists_it(self):
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (self.board_copy["id"],))
        relation = main_feed_relation()
        rows = self.anon_rows(f"select id from public.{relation}")
        self.assertEqual(sorted(r[0] for r in rows), ["greenhouse:acme:789"])
        rows = self.anon_rows("select id from public.top_jobs(45, 24, 0, null, null, null, null)")
        self.assertEqual(sorted(r[0] for r in rows), ["greenhouse:acme:789"])

    def test_job_that_moved_on_its_board_stays_visible(self):
        # Workday puts the location in the link, so a moved job closes one row and opens another.
        base = "https://acme.wd5.myworkdayjobs.com/Careers/job/"
        moved = [{**self.board_copy, "id": f"workday:acme/Careers/wd5:/job/{place}/Engineer_123",
                  "source": "workday", "title": "Engineer Intern", "url": f"{base}{place}/Engineer_123"}
                 for place in ("USA", "Remote")]
        self.assertEqual(job_identity(moved[0]), job_identity(moved[1]))
        feed = {**self.feed_copy, "id": "simplify:moved", "title": "Engineer Intern", "url": moved[0]["url"]}
        db.upsert_jobs([moved[0], feed], self.feed_seen)
        db.upsert_jobs([moved[1]], self.board_seen)
        query = f"select id from public.{main_feed_relation()} where title = 'Engineer Intern'"
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (moved[0]["id"],))
        self.assertEqual(self.anon_rows(query), [(moved[1]["id"],)])
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (moved[1]["id"],))
        self.assertEqual(self.anon_rows(query), [])

    def test_outdated_open_listing_does_not_revive_a_job_closed_after_moving(self):
        base = "https://acme.wd5.myworkdayjobs.com/Careers/job/"
        old, new = [{**self.board_copy, "id": f"workday:acme/Careers/wd5:/job/{place}/Engineer_123",
                     "source": "workday", "title": "Engineer Intern", "url": f"{base}{place}/Engineer_123"}
                    for place in ("USA", "Remote")]
        feed = {**self.feed_copy, "id": "simplify:moved", "title": "Engineer Intern", "url": old["url"]}
        db.upsert_jobs([old], self.feed_seen)
        db.upsert_jobs([new, feed], self.board_seen)
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (new["id"],))
        self.assertEqual(self.anon_rows(
            f"select id from public.{main_feed_relation()} where title = 'Engineer Intern'"), [])

    def test_closed_feed_copy_preserves_board_terms(self):
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (self.feed_copy["id"],))
        rows = self.anon_rows(f"select id, terms from public.{main_feed_relation()} where id = %s",
                              (self.board_copy["id"],))
        self.assertEqual(rows, [(self.board_copy["id"], ["Summer 2027"])])
        rows = self.anon_rows("select id from public.top_jobs(45, 24, 0, null, 'Summer 2027', null, null)")
        self.assertIn((self.board_copy["id"],), rows)

    def test_identity_with_no_open_copies_is_hidden(self):
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("delete from public.jobs where id = %s", (self.board_copy["id"],))
            conn.execute("update public.jobs set closed_at = now() where id = %s", (self.feed_copy["id"],))
        rows = self.anon_rows(f"select id from public.{main_feed_relation()} where id = %s",
                              (self.feed_copy["id"],))
        self.assertEqual(rows, [])

    def test_closed_board_hides_matched_open_shortlink(self):
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03",
                 "url": "https://go.vansh.nyc/1Im"}
        db.upsert_jobs([vansh], self.feed_seen)
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (self.board_copy["id"],))
        rows = self.anon_rows(f"select id from public.{main_feed_relation()} where title = 'SWE Intern'")
        self.assertEqual(rows, [])
        rows = self.anon_rows("select id from public.top_jobs(45, 24, 0, null, null, null, null)")
        self.assertNotIn((vansh["id"],), rows)

    def test_closed_board_with_ambiguous_candidates_does_not_hide_shortlink(self):
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03",
                 "url": "https://go.vansh.nyc/1Im"}
        second = {**self.board_copy, "id": "greenhouse:acme:124",
                  "url": "https://boards.greenhouse.io/acme/jobs/124"}
        db.upsert_jobs([vansh, second], self.feed_seen)
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (self.board_copy["id"],))
        rows = self.anon_rows(f"select id from public.{main_feed_relation()} where title = 'SWE Intern'")
        self.assertEqual(sorted(r[0] for r in rows), ["greenhouse:acme:124", vansh["id"]])
        rows = self.anon_rows("select id from public.top_jobs(45, 24, 0, null, null, null, null)")
        self.assertIn((vansh["id"],), rows)

    def test_closed_shortlink_does_not_hide_matched_open_board(self):
        vansh = {**self.feed_copy, "id": "vanshb03:short", "source": "vanshb03",
                 "url": "https://go.vansh.nyc/1Im", "terms": ["Fall 2027", "Summer 2027"]}
        seen = self.feed_seen - timedelta(days=1)
        db.upsert_jobs([vansh], seen)
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("update public.jobs set closed_at = now() where id = %s", (vansh["id"],))
        rows = self.anon_rows(f"select id, terms, first_seen from public.{main_feed_relation()} where title = 'SWE Intern'")
        self.assertEqual(rows, [(self.board_copy["id"], ["Fall 2027", "Summer 2027"], seen)])


if __name__ == "__main__":
    unittest.main()
