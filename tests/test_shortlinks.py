"""Shortlinks must acquire the same exact identity as the original posting."""
import unittest
from unittest.mock import Mock, patch

import pipeline
import watcher
from job_utils import job_identity


SHORT = 'https://go.vansh.nyc/1Im'
# Public feed and Location header observed on 2026-12-14.
TARGET = 'https://jobs.nvidia.com/careers/job/893398824101'


class ShortlinkPipelineTests(unittest.TestCase):
    def test_pipeline_resolves_shortlink_before_upsert_without_changing_feed_id(self):
        job = {'id': 'vanshb03:f5243bbd-b00b-42b4-8959-b3e5d483e38a',
               'company': 'NVIDIA', 'title': 'Developer Technology Intern, AI',
               'location': 'Santa Clara, CA', 'terms': ['Summer 2027'], 'url': SHORT}
        jobs = watcher.DiscoveredJobs([job], {})
        response = Mock(status_code=302, headers={'Location': TARGET})
        # No database or network I/O: exercise the actual scheduled entrypoint.
        connection = Mock()
        connection.__enter__ = Mock(return_value=connection)
        connection.__exit__ = Mock(return_value=False)
        connection.execute.return_value.fetchone.return_value = None
        with patch.object(pipeline.state_db, '_connect', return_value=connection), \
             patch.object(pipeline.watcher, 'discover', return_value=jobs), \
             patch.object(pipeline.db, 'sync_default_top_companies'), \
             patch.object(pipeline.db, 'close_missing_feed_jobs'), \
             patch.object(pipeline.db, 'close_missing_jobs'), \
             patch.object(pipeline.db, 'upsert_jobs', return_value=set()) as upsert, \
             patch('requests.head', return_value=response), \
             patch('net_safety.is_public_url', return_value=True):
            pipeline.main()
        saved = upsert.call_args.args[0][0]
        self.assertEqual(saved['id'], job['id'])
        self.assertEqual(job_identity(saved), job_identity({'url': TARGET}))
        self.assertEqual(saved['url'], TARGET)
