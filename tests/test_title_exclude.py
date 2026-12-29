import json
import re
import unittest
from pathlib import Path
from unittest.mock import patch, MagicMock
from datetime import datetime, timezone, timedelta

import db
import pipeline
import watcher
from project_config import validate_config


class TitleExcludeTests(unittest.TestCase):
    def test_real_titles_and_guard(self):
        cfg = json.loads(Path('config.json').read_text())
        patterns = [re.compile(p, re.I) for p in cfg['title_exclude']]
        self.assertEqual(len(patterns), 8)
        for title in ('Global Retail Client Experience Intern', 'Product Marketing Intern', 'People Operations Intern', 'Internal Audit Intern', 'Sales Development Representative Intern', 'Legal Intern', 'Events Intern'):
            with self.subTest(title=title):
                self.assertTrue(any(p.search(title) for p in patterns))
        for title in ('Marketing Analytics Intern', 'Sales Engineer Intern', 'Technology Intern - Merchandising', 'Code Audit Intern', 'Software Engineering Intern - HR Platform'):
            with self.subTest(title=title):
                self.assertFalse(any(p.search(title) for p in patterns))

    def test_pharmacy_intern_titles(self):
        cfg = json.loads(Path('config.json').read_text())
        for title in ('Pharmacy Intern', '(CAN) Pharmacy Intern', 'Pharmacy Grad Intern (Hrly)',
                      'Pharmacy Pre-Grad Intern - WM', '(USA) Pharmacy Pre-Grad Intern - WM',
                      "Pharmacy Pre Grad Intern - Sam's", "Pre Grad Intern - Sam's"):
            with self.subTest(title=title):
                self.assertFalse(watcher.matches(title, cfg['include_keywords'], cfg['exclude_keywords']))
        for title in ('2027 Data Analytics Intern, Specialty Pharmacy (Undergraduate)',
                      'Pharmacy Services Data Analytics Intern', 'Undergraduate Software Intern',
                      'Software Engineering Intern (Pre-Graduate)', 'Graduate Intern - Data Science'):
            with self.subTest(title=title):
                self.assertTrue(watcher.matches(title, cfg['include_keywords'], cfg['exclude_keywords']))

    def test_validation(self):
        for value in ('retail', [2], ['[']):
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_config({'companies': [], 'title_exclude': value})

    def test_raw_feed_title_exclusions_include_old_and_hidden(self):
        cfg = {'title_exclude': ['retail'], 'simplify': {'max_age_days': 1}}
        items = [{'id': 'x', 'title': 'Retail Intern', 'active': True, 'is_visible': False},
                 {'id': 'y', 'title': 'Retail Software Engineer', 'active': True},
                 {'id': 'z', 'title': 'Retail Intern', 'active': False}]
        with patch.object(watcher, 'source_items', return_value=items):
            found = watcher.fetch_simplify(cfg)
        self.assertEqual(found.present_ids, {'simplify:x', 'simplify:y'})
        self.assertEqual(found.title_excluded_ids, {'simplify:x', 'simplify:y'})

    def test_jobright_completeness_uses_all_rows_before_exclusion(self):
        rows = "\n".join(
            f"| **[Acme](https://acme.test)** | **[Retail Intern](https://jobright.ai/jobs/info/{i:024x})** | Remote | x | Dec 01 |"
            for i in range(100))
        with patch.object(watcher, 'get_text', return_value=rows):
            found = watcher.fetch_jobright({'title_exclude': ['retail'], 'jobright': {'repos': ['test']}})
        self.assertEqual(len(found.present_ids), 100)
        self.assertEqual(found.title_excluded_ids, found.present_ids)

    def test_discovery_filters_boards_and_feeds_but_preserves_raw_board(self):
        board = [{'id': 'greenhouse:acme:1', 'title': 'Retail Intern', 'location': '', 'url': 'https://example.com/1'},
                 {'id': 'greenhouse:acme:2', 'title': 'Software Intern', 'location': '', 'url': 'https://example.com/2'}]
        cfg = {'companies': [{'name': 'Acme', 'ats': 'greenhouse', 'board': 'acme'}],
               'title_exclude': ['retail'], 'simplify': {'enabled': False}}
        def fetch(_):
            watcher.SOURCE_HEALTH[watcher.board_url('greenhouse', 'acme')] = {'ok': True}
            return board
        with patch.dict(watcher.ATS_FETCHERS, {'greenhouse': fetch}):
            found = watcher.discover(cfg)
        self.assertEqual([j['id'] for j in found], ['greenhouse:acme:2'])
        self.assertEqual(found.boards['greenhouse:acme'], board)

    def test_pipeline_board_filter_preserves_capped_workday_sightings(self):
        board = {'greenhouse:acme': [{'id': 'greenhouse:acme:1', 'title': 'Retail Intern'}],
                 'workday:acme': [{'id': 'workday:acme:1', 'title': 'Retail Intern'}]}
        found = watcher.DiscoveredJobs([], board, workday_checks={'workday:acme:1': 'removed'}, workday_checked_at=1)
        cfg = {'companies': [], 'title_exclude': ['retail']}
        with patch.object(pipeline.CONFIG_PATH.__class__, 'read_text', return_value=json.dumps(cfg)), \
             patch.object(watcher, 'discover', return_value=found), \
             patch.object(pipeline.state_db, 'load_health', return_value={}), \
             patch.object(pipeline.state_db, 'save_health'), \
             patch.object(pipeline.db, 'sync_default_top_companies'), \
             patch.object(pipeline.db, 'connect'), \
             patch.object(pipeline.db, 'refresh_feed_snapshot'), \
             patch.object(pipeline.db, 'upsert_jobs', return_value=set()), \
             patch.object(pipeline.db, 'close_missing_feed_jobs'), \
             patch.object(pipeline.db, 'close_missing_jobs') as close, \
             patch.object(pipeline.db, 'close_confirmed_workday_jobs') as confirmed:
            pipeline.main()
        self.assertEqual(close.call_args.args[1], set())
        self.assertIn('workday:acme:1', confirmed.call_args.args[1])

    def test_feed_retention_guard_uses_raw_presence(self):
        now = datetime(2026, 12, 1, tzinfo=timezone.utc)
        conn = MagicMock(); conn.__enter__.return_value = conn
        state = {}
        def execute(sql, params=()):
            nonlocal state
            result = MagicMock()
            if 'select value from public.state_docs' in sql: result.fetchone.return_value = (state,)
            elif 'select id, last_seen' in sql: return [(f'simplify:{i}', now) for i in range(4)]
            elif 'update public.state_docs' in sql: state = params[0].obj
            return result
        conn.execute.side_effect = execute
        raw = {'simplify': {f'simplify:{i}' for i in range(4)}}
        excluded = {'simplify': {f'simplify:{i}' for i in range(3)}}
        with patch.object(db, 'connect', return_value=conn):
            db.close_missing_feed_jobs(raw, now, title_excluded_ids=excluded)
            self.assertEqual(set(state['missing']), excluded['simplify'])
            db.close_missing_feed_jobs(raw, now + timedelta(hours=24), title_excluded_ids=excluded)
        updates = [c for c in conn.execute.call_args_list if 'set closed_at' in c.args[0]]
        self.assertEqual(set(updates[-1].args[1][2]), excluded['simplify'])
