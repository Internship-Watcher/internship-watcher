"""Read Oracle Candidate Experience keyword results with a shared board budget."""

import json
import re
import time
from dataclasses import dataclass
from http.client import HTTPException
from typing import TypedDict
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

import net_safety
from job_feeds import board_text, board_url, oracle_board_parts

PAGE_SIZE = 200  # Oracle caps candidate search pages at 200.
MAX_BODY_BYTES = 256 * 1024
BOARD_SECONDS = 6
REQUEST_SECONDS = 3
FIELDS = "TotalJobsCount,SiteNumber,Keyword,Limit,Offset;requisitionList:Id,Title,PrimaryLocation"


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = build_opener(ProxyHandler({}), _NoRedirect())


class Posting(TypedDict):
    id: str
    title: str
    location: str
    url: str


@dataclass
class Scan:
    jobs: list[Posting]
    complete: bool = False
    error: str | None = None


def fetch_json(url: str, deadline: float) -> object:
    request = Request(url, headers={"User-Agent": "internship-watcher/1.0", "Accept": "application/json"})
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError
    with _OPENER.open(request, timeout=min(remaining, REQUEST_SECONDS)) as response:
        if response.status != 200:
            raise ValueError(f"HTTP {response.status}")
        payload = bytearray()
        while True:
            if time.monotonic() >= deadline:
                raise TimeoutError
            chunk = response.read1(min(16 * 1024, MAX_BODY_BYTES + 1 - len(payload)))
            payload.extend(chunk)
            if len(payload) > MAX_BODY_BYTES:
                raise ValueError("Oracle response exceeds size limit")
            if not chunk:
                # read1 ends quietly when the connection drops before Content-Length.
                if response.length:
                    raise ValueError("Oracle response was shorter than declared")
                return json.loads(payload)


def _page(url: str, board: str, host: str, site: str, keyword: str, offset: int,
          deadline: float) -> tuple[dict[str, Posting], int]:
    finder_suffix = (f",limit={PAGE_SIZE},offset={offset},keyword={keyword}"
                     ",useExactKeywordFlag=false,executeSpellCheckFlag=false")
    data = fetch_json(url + quote(finder_suffix, safe="") + "&" + urlencode({
        "onlyData": "true", "fields": FIELDS,
    }), deadline)
    items = data.get("items") if isinstance(data, dict) else None
    item = items[0] if isinstance(items, list) and len(items) == 1 else None
    if (not isinstance(item, dict) or item.get("SiteNumber") != site or item.get("Keyword") != keyword
            or item.get("Limit") != PAGE_SIZE or item.get("Offset") != offset):
        raise ValueError("Unexpected Oracle search envelope")
    total = item.get("TotalJobsCount")
    rows = item.get("requisitionList")
    if (type(total) is not int or total < offset or not isinstance(rows, list)
            or len(rows) != min(PAGE_SIZE, total - offset)):
        raise ValueError("Oracle results did not match the reported total")
    jobs: dict[str, Posting] = {}
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("Invalid Oracle posting")
        posting_id = row.get("Id")
        if type(posting_id) is int:
            posting_id = str(posting_id)
        if (not isinstance(posting_id, str) or not re.fullmatch(r"[0-9]{1,32}", posting_id)
                or posting_id in jobs or not isinstance(row.get("Title"), str)
                or not row["Title"].strip() or not isinstance(row.get("PrimaryLocation"), str)):
            raise ValueError("Invalid or repeated Oracle posting")
        jobs[posting_id] = {
            "id": f"oracle:{board}:{posting_id}",
            "title": board_text(row["Title"]),
            "location": board_text(row["PrimaryLocation"]),
            "url": f"https://{host}/hcmUI/CandidateExperience/en/sites/{site}/job/{posting_id}",
        }
    return jobs, total


def scan(board: str) -> Scan:
    host, site = oracle_board_parts(board)
    url = board_url("oracle", board)
    deadline = time.monotonic() + BOARD_SECONDS
    jobs: dict[str, Posting] = {}
    pending: list[tuple[str, int, dict[str, Posting]]] = []
    try:
        if not net_safety.is_public_url(url):
            raise ValueError("Oracle host did not resolve to public addresses")
        for keyword in ("internship", "co-op"):
            page, total = _page(url, board, host, site, keyword, 0, deadline)
            jobs.update(page)
            if len(page) < total:
                pending.append((keyword, total, page))
        # Use the last request for a second page when a main search overflows.
        # This skips the alternate spelling, so even a finished page is presence-only.
        # Report it as an error: closing stays paused until the budget is raised.
        if pending:
            keyword, expected, first = pending[0]
            page, total = _page(url, board, host, site, keyword, PAGE_SIZE, deadline)
            if total != expected or first.keys() & page.keys():
                raise ValueError("Oracle results changed during pagination")
            jobs.update(page)
            return Scan(list(jobs.values()), error="Too many Oracle results for the request budget")
        page, total = _page(url, board, host, site, "coop", 0, deadline)
        jobs.update(page)
        return Scan(list(jobs.values()), complete=len(page) == total)
    except HTTPError as exc:
        exc.close()
        return Scan(list(jobs.values()), error=f"HTTP {exc.code}")
    except (OSError, HTTPException, ValueError, RecursionError) as exc:
        error = type(exc).__name__
        if isinstance(exc, ValueError) and not isinstance(exc, json.JSONDecodeError):
            error = str(exc)
        return Scan(list(jobs.values()), error=error)
