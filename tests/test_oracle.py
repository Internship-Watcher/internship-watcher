import copy
import json
import unittest
from datetime import datetime, timedelta, timezone
from email.message import Message
from http.client import HTTPResponse
from io import BytesIO, StringIO
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from unittest.mock import Mock, patch

import db
import net_safety
import pipeline
import verify_boards
import watcher
from job_feeds import board_url
from job_utils import job_identity
from project_config import validate_config
from test_db import RecordingBoardConnection

FIXTURES = Path(__file__).parent / "fixtures"
BOARD = "fa-etbx-saasfaprod1.fa.ocs.oraclecloud.com/nfcu"
SOURCE = f"oracle:{BOARD}"
ENDPOINT = f"https://{BOARD.split('/')[0]}/hcmRestApi/resources/latest/recruitingCEJobRequisitions"
COMPANY = {"ats": "oracle", "board": BOARD, "name": "Navy Federal"}
CFG = {"companies": [COMPANY], "simplify": {"enabled": False}, "include_keywords": ["intern", "internship"]}


class OracleTests(unittest.TestCase):
    def setUp(self):
        self.pages = json.loads((FIXTURES / "oracle_navy.json").read_text())
        self.enterContext(patch.object(watcher, "SOURCE_HEALTH", {}))
        self.enterContext(patch.object(net_safety, "is_public_url", return_value=True))

    def scan(self, *pages):
        with patch("oracle_boards.fetch_json", side_effect=pages) as request, \
             patch("oracle_boards.PAGE_SIZE", 2):
            jobs = watcher.discover(CFG)
        calls = [parse_qs(urlsplit(c.args[0]).query)["finder"][0] for c in request.call_args_list]
        return jobs, calls

    def test_paging_preserves_title_independent_ids_and_budget(self):
        jobs, calls = self.scan(self.pages["first"], self.pages["co-op"], self.pages["second"])
        ids = {job["id"] for job in jobs}
        self.assertEqual(len(ids), 3)
        self.assertTrue(all(job_id.startswith(SOURCE + ":") for job_id in ids))
        self.assertEqual(len(calls), 3)
        self.assertIn("offset=2", calls[-1])
        # The omitted spelling search keeps this scan from closing anything, and says so.
        health = watcher.SOURCE_HEALTH[board_url("oracle", BOARD)]
        self.assertEqual((health["ok"], health["alert_only"]), (False, True))
        self.assertIn("Too many", health["error"])
        first = self.pages["first"]["items"][0]
        first["TotalJobsCount"] = 2
        first["requisitionList"][0]["Title"] = "Renamed Software Internship"
        next_scan, _ = self.scan(self.pages["first"], self.pages["co-op"], self.pages["coop"])
        self.assertEqual(ids & {job["id"] for job in next_scan}, {SOURCE + ":" + row["Id"]
                                                                for row in first["requisitionList"]})
        self.assertEqual(next_scan[0]["title"], "Renamed Software Internship")

    def test_changed_total_truncated_page_and_invalid_row_do_not_authorize_closure(self):
        second = self.pages["second"]
        for kind in ("changed", "short", "missing", "repeat", "failed", "wrong-site"):
            with self.subTest(kind=kind):
                page = copy.deepcopy(second)
                envelope = page["items"][0]
                if kind == "changed":
                    envelope["TotalJobsCount"] = 4
                elif kind == "short":
                    envelope["requisitionList"] = []
                elif kind == "missing":
                    envelope["requisitionList"][0].pop("PrimaryLocation")
                elif kind == "repeat":
                    envelope["requisitionList"][0] = self.pages["first"]["items"][0]["requisitionList"][0]
                elif kind == "failed":
                    page = TimeoutError()
                else:
                    envelope["SiteNumber"] = "different"
                jobs, _ = self.scan(self.pages["first"], self.pages["co-op"], page)
                health = watcher.SOURCE_HEALTH[board_url("oracle", BOARD)]
                self.assertTrue(not health["ok"] or health["truncated"])
                self.assertEqual(len(jobs), 2)

    def test_zero_result_board_is_complete_and_verifiable(self):
        pages = (self.pages["empty"], self.pages["co-op"], self.pages["coop"])
        jobs, calls = self.scan(*pages)
        self.assertEqual(jobs.boards, {SOURCE: []})
        self.assertEqual(len(calls), 3)
        self.assertFalse(watcher.SOURCE_HEALTH[board_url("oracle", BOARD)]["truncated"])
        with patch("oracle_boards.fetch_json", side_effect=pages), patch("oracle_boards.PAGE_SIZE", 2), \
             patch("sys.stdout", new_callable=StringIO) as output:
            self.assertEqual(verify_boards.main(["--candidate", "oracle", BOARD]), 0)
        self.assertIn("— 0 jobs", output.getvalue())

    def test_bad_host_rejected_before_any_dns_or_network(self):
        hosts = ("oraclecloud.com", "x.oraclecloud.com.evil.test", "x@oraclecloud.com",
                 "www.oraclecloud.com:8443", "x..oraclecloud.com", "x.oraclecloud.com%2Fetc")
        with patch.object(net_safety, "is_public_url") as public, patch("urllib.request.OpenerDirector.open") as get:
            for host in hosts:
                board = f"{host}/nfcu"
                with self.subTest(board=board), self.assertRaises(ValueError):
                    validate_config({"companies": [{**COMPANY, "board": board}]})
                with self.assertRaises(ValueError):
                    board_url("oracle", board)
            public.assert_not_called()
            get.assert_not_called()

    def test_transport_checks_dns_refuses_redirect_and_caps_response(self):
        with patch.object(net_safety, "is_public_url", return_value=False), \
             patch("urllib.request.OpenerDirector.open") as get:
            self.assertEqual(watcher.fetch_oracle(BOARD), [])
            get.assert_not_called()
        with patch.object(net_safety, "is_public_url", return_value=True), \
             patch("http.client.HTTPSConnection.getresponse") as response, \
             patch("http.client.HTTPSConnection.request") as request:
            socket = Mock()
            socket.makefile.return_value = BytesIO(
                b"HTTP/1.1 302 Found\r\nLocation: https://other.oraclecloud.com/hop\r\n\r\n")
            outgoing = HTTPResponse(socket)
            outgoing.begin()
            response.return_value = outgoing
            self.assertEqual(watcher.fetch_oracle(BOARD), [])
            request.assert_called_once()
            self.assertIn("302", watcher.SOURCE_HEALTH[board_url("oracle", BOARD)]["error"])
        with patch.object(net_safety, "is_public_url", return_value=True), \
             patch("urllib.request.OpenerDirector.open", return_value=self.response(200, b"x" * 17)), \
             patch("oracle_boards.MAX_BODY_BYTES", 16):
            self.assertEqual(watcher.fetch_oracle(BOARD), [])
            self.assertIn("size", watcher.SOURCE_HEALTH[board_url("oracle", BOARD)]["error"])

    @staticmethod
    def response(status, body):
        socket = Mock()
        socket.makefile.return_value = BytesIO(f"HTTP/1.1 {status} Reply\r\n\r\n".encode() + body)
        response = HTTPResponse(socket)
        response.begin()
        return response

    def test_partial_http_reply_cannot_authorize_closure(self):
        page = copy.deepcopy(self.pages["empty"])
        page["items"][0]["Limit"] = 200
        with patch("urllib.request.OpenerDirector.open",
                   return_value=self.response(206, json.dumps(page).encode())) as request:
            self.assertEqual(watcher.fetch_oracle(BOARD), [])
        self.assertIn("206", watcher.SOURCE_HEALTH[board_url("oracle", BOARD)]["error"])
        request.assert_called_once()

    def test_reply_shorter_than_its_declared_length_cannot_authorize_closure(self):
        page = copy.deepcopy(self.pages["empty"])
        page["items"][0]["Limit"] = 200
        body = json.dumps(page).encode()
        socket = Mock()
        # The JSON is complete, but the server promised ten more bytes.
        socket.makefile.return_value = BytesIO(
            f"HTTP/1.1 200 OK\r\nContent-Length: {len(body) + 10}\r\n\r\n".encode() + body)
        response = HTTPResponse(socket)
        response.begin()
        with patch("urllib.request.OpenerDirector.open", return_value=response) as request:
            self.assertEqual(watcher.fetch_oracle(BOARD), [])
        health = watcher.SOURCE_HEALTH[board_url("oracle", BOARD)]
        self.assertFalse(health["ok"])
        self.assertIn("shorter", health["error"])
        request.assert_called_once()

    def test_cross_search_duplicates_and_simplify_links_share_identity(self):
        initial = self.pages["first"]["items"][0]
        initial["TotalJobsCount"] = 2
        self.pages["co-op"]["items"][0].update(TotalJobsCount=1, requisitionList=initial["requisitionList"][:1])
        jobs, _ = self.scan(self.pages["first"], self.pages["co-op"], self.pages["coop"])
        self.assertEqual(len(jobs), 2)
        for link in json.loads((FIXTURES / "oracle_simplify.json").read_text()):
            with self.subTest(company=link["company_name"]):
                url = urlsplit(link["url"])
                site, _, posting = url.path.split("/")[-3:]
                page = copy.deepcopy(self.pages["first"])
                page["items"][0].update(SiteNumber=site, Limit=200, TotalJobsCount=1,
                                        requisitionList=[{"Id": posting, "Title": "New title",
                                                          "PrimaryLocation": "Remote"}])
                empty = []
                for term in ("co-op", "coop"):
                    result = copy.deepcopy(self.pages[term])
                    result["items"][0].update(SiteNumber=site, Limit=200, TotalJobsCount=0, requisitionList=[])
                    empty.append(result)
                with patch("oracle_boards.fetch_json", side_effect=[page, *empty]):
                    direct, = watcher.fetch_oracle(f"{url.hostname}/{site}")
                self.assertEqual(job_identity(direct), job_identity(link))

    def test_pipeline_only_closes_after_complete_scans_and_normal_grace(self):
        start = datetime(2026, 12, 31, tzinfo=timezone.utc)
        job_id = SOURCE + ":111"
        for empty, grace in ((False, 24), (True, 96)):
            first = copy.deepcopy(self.pages["empty"] if empty else self.pages["first"])
            if not empty:
                first["items"][0]["TotalJobsCount"] = 2
            conn = RecordingBoardConnection({job_id: (start - timedelta(hours=1), None)})
            pages = [first, self.pages["co-op"], self.pages["coop"]]
            with self.subTest(empty=empty), \
                 patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=json.dumps(CFG)), \
                 patch.object(watcher, "WORKDAY_RESULTS_LOADER", None), \
                 patch.object(pipeline.state_db, "load_health", return_value={}), \
                 patch.object(pipeline.state_db, "save_health"), \
                 patch.object(pipeline, "publish_monitor_health", return_value=True), \
                 patch.multiple(db, connect=lambda: conn, sync_default_top_companies=lambda cfg: None,
                                upsert_jobs=lambda *args, **kwargs: set(), refresh_feed_snapshot=lambda: None,
                                read_data_summary=lambda stamp: {"open_jobs": 0}), patch("oracle_boards.PAGE_SIZE", 2):
                for hour, replies in ((0, pages), (grace - 1, pages),
                                      (grace, [self.pages["first"], self.pages["co-op"],
                                               HTTPError(ENDPOINT, 503, "Unavailable", Message(), None)]),
                                      (grace + 1, pages)):
                    observed = start + timedelta(hours=hour)
                    with patch.object(pipeline.time, "time", return_value=observed.timestamp()), \
                         patch("oracle_boards.fetch_json", side_effect=replies):
                        self.assertEqual(pipeline.main(), 0)
                    self.assertEqual(conn.jobs[job_id][1], observed if hour > grace else None)
