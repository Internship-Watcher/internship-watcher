import json
import unittest
from unittest.mock import MagicMock, patch

import state_db
from compressed_json import compress_json


class HealthStorageTests(unittest.TestCase):
    def setUp(self):
        self.conn = MagicMock()
        self.conn.__enter__.return_value = self.conn
        patcher = patch.object(state_db, "_connect", return_value=self.conn)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.marker = {"fetched_at": "2026-12-29T00:00:00Z", "matching_jobs": 13}
        self.health = {"matching_jobs": 25, "workday_processed": self.marker,
                       "sources": {"https://example.invalid": {"ok": False, "error": "Não disponível"}}}

    def read(self, document):
        self.conn.execute.return_value.fetchone.return_value = (document,)
        return state_db.load_health()

    def test_legacy_health_is_read(self):
        self.assertEqual(self.read(self.health), self.health)

    def test_both_formats_keep_healthy_records_and_discard_bad_numbers(self):
        valid = {"https://ok.example": {"ok": True, "retry_at": 0, "last_attempt": 17.5}}
        bad = {
            "https://bad-retry.example": {"retry_at": "bad"},
            "https://bad-attempt.example": {"last_attempt": True},
            "https://bad-outage.example": {"failing_since": float("nan")},
            "https://bad-laptop.example": {"laptop_unavailable_since": float("inf")},
            "https://bad-unavailable.example": {"unavailable_since": -(10 ** 400)},
            "https://bad-empty.example": {"empty_since": None},
            "https://bad-scan.example": {"raw_scan_at": []},
            "https://bad-grace.example": {"empty_grace_hours": {}},
            "https://bad-shape.example": False,
        }
        sources = {**valid, **bad}
        fields = {"matching_jobs": 25, "workday_processed": self.marker}
        for stored in ({"sources": sources}, {"sources_zlib": compress_json(json.dumps(sources).encode())}):
            with self.subTest(format=list(stored)):
                self.assertEqual(self.read({**fields, **stored}), {**fields, "sources": valid})

    def test_write_compresses_only_sources_and_rolls_back_marker_on_failed_delivery(self):
        def confirm():
            document = self.conn.execute.call_args.args[1][0].obj
            self.assertEqual(document["workday_processed"], self.marker)
            self.assertEqual(document.get("sources", {}), {})  # An old pipeline refetches Workday.
            self.assertIn("zlib_b64", document["sources_zlib"])
            self.assertEqual(self.read(document), self.health)
            return False

        self.assertFalse(state_db.save_health(self.health, confirm=confirm))
        document = self.conn.execute.call_args.args[1][0].obj
        self.assertEqual(self.read(document), {k: v for k, v in self.health.items() if k != "workday_processed"})
        self.assertEqual(self.health["workday_processed"], self.marker)

    def test_bad_payload_keeps_scalars_and_marker_and_discards_sources(self):
        for envelope in ({"zlib_b64": "!"}, compress_json(b"[]"),
                         compress_json(b'{"bad": false}'),
                         compress_json(json.dumps({"x": {"error": "x" * 200}}).encode())):
            with self.subTest(envelope=envelope), patch.object(state_db, "MAX_HEALTH_SOURCE_BYTES", 128):
                damaged = {k: v for k, v in self.health.items() if k != "sources"}
                decoded = self.read({**damaged, "sources_zlib": envelope})
                self.assertEqual(decoded, damaged)

    def test_reader_bounds_encoded_data_before_decoding(self):
        with patch.object(state_db, "MAX_HEALTH_SOURCE_BYTES", 128), \
             patch.object(state_db, "decompress_json") as decode:
            self.assertEqual(self.read({"sources_zlib": {"zlib_b64": "A" * 500}}), {})
            decode.assert_not_called()

    def test_oversize_sources_can_still_be_written_as_legacy(self):
        with patch.object(state_db, "MAX_HEALTH_SOURCE_BYTES", 16):
            self.assertTrue(state_db.save_health(self.health))
        document = self.conn.execute.call_args.args[1][0].obj
        self.assertEqual(document, self.health)
