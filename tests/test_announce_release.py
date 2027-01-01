import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import Mock, patch

import requests

import announce_release as ar

URL = 'https://discord.com/api/webhooks/123/secret-part'
NOTES = """
Rollout: nothing to apply.

### Announcement

**New on INTRN:** a thing you can use.

It works on phones too.

### Added

- Site: a thing (`internal_name`).
"""


class AnnouncementTextTest(unittest.TestCase):
    def test_takes_only_the_announcement_section(self):
        self.assertEqual(ar.announcement(NOTES), '**New on INTRN:** a thing you can use.\n\nIt works on phones too.')
        self.assertEqual(ar.announcement(NOTES.replace('\n', '\r\n')), ar.announcement(NOTES))
        self.assertEqual(ar.announcement('### Announcement\nLast section'), 'Last section')

    def test_no_section_or_an_empty_one_means_nothing_to_post(self):
        for notes in (None, '', '### Added\n\n- A thing', '### Announcement\n\n### Added\n- A thing',
                      '### Announcements are planned\n\nNot this'):
            self.assertEqual(ar.announcement(notes), '')


class MainTest(unittest.TestCase):
    def run_main(self, body: Any = NOTES, url: Any = URL, status: Any = 200, error: Any = None, **release: Any):
        with tempfile.TemporaryDirectory() as folder:
            event = Path(folder, 'event.json')
            event.write_text(json.dumps({'release': {'tag_name': 'v1.5.0', 'body': body, **release}}), encoding='utf-8')
            out = io.StringIO()
            with patch.dict('os.environ', {'GITHUB_EVENT_PATH': str(event), 'DISCORD_ANNOUNCE_WEBHOOK': url}), \
                    patch('announce_release.requests.post', side_effect=error, return_value=Mock(status_code=status)) as post, \
                    contextlib.redirect_stdout(out):
                try:
                    ar.main()
                    failed = None
                except SystemExit as stop:
                    failed = str(stop)
        self.assertNotIn('secret-part', out.getvalue() + (failed or ''))
        return post, failed

    def test_posts_once_and_pings_nobody(self):
        post, failed = self.run_main()
        self.assertIsNone(failed)
        post.assert_called_once()
        sent = post.call_args.kwargs
        self.assertEqual(sent['json'], {'content': ar.announcement(NOTES), 'allowed_mentions': {'parse': []}, 'flags': 4})
        self.assertFalse(sent['allow_redirects'])

    def test_posts_nothing_without_an_announcement_or_for_a_prerelease(self):
        for case in ({'body': None}, {'body': '### Fixed\n- A fix', 'url': ''}, {'prerelease': True}):
            post, failed = self.run_main(**case)
            post.assert_not_called()
            self.assertIsNone(failed)

    def test_stops_before_posting_when_something_is_wrong(self):
        for case in ({'url': ''}, {'url': 'https://example.com/api/webhooks/123/secret-part'},
                     {'body': '### Announcement\n' + 'x' * 2001}):
            post, failed = self.run_main(**case)
            post.assert_not_called()
            self.assertTrue(failed)

    def test_a_failed_post_fails_the_run_without_showing_the_link(self):
        for case in ({'status': 404}, {'status': 302}, {'error': requests.ConnectionError(f'cannot reach {URL}')}):
            _, failed = self.run_main(**case)
            self.assertTrue(failed)


if __name__ == '__main__':
    unittest.main()
