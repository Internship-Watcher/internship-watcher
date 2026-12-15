import json
import re
import unittest
from pathlib import Path
from unittest.mock import patch, MagicMock
from datetime import datetime, timezone, timedelta

import db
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
