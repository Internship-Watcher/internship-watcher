"""Fetch and filter job postings from company boards and aggregate feeds.

`pipeline.py` calls `discover()` and writes the results to the database.
"""

import hashlib
import json
import os
import re
import sys
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta
from email.utils import parsedate_to_datetime
from functools import lru_cache
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse

import requests

import oracle_boards
import usajobs_feed
from job_feeds import BOARD_APIS, INVALID_DB_TEXT, board_text, board_url, company_board, feed_items, valid_posting_id
from job_utils import canonical_url, clean_job, clean_text, posted_at, term_matches
from project_config import DEFAULT_NEW_GRAD_MAX_AGE_DAYS, NEW_GRAD_FEED_SOURCES, workday_link_checks_enabled
from workday_results import UnchangedResults, parse_fetched_at

ROOT = Path(__file__).parent
CONFIG_PATH = ROOT / "config.json"

SIMPLIFY_URL = (
    "https://raw.githubusercontent.com/SimplifyJobs/"
    "Summer2027-Internships/dev/.github/scripts/listings.json"
)

VANSHB03_URL = (
    "https://raw.githubusercontent.com/vanshb03/"
    "Summer2027-Internships/dev/.github/scripts/listings.json"
)

NEW_GRAD_FEED_URLS = {
    "simplify_new_grad": "https://raw.githubusercontent.com/SimplifyJobs/New-Grad-Positions/dev/.github/scripts/listings.json",
    "vanshb03_new_grad": "https://raw.githubusercontent.com/vanshb03/New-Grad-2027/dev/.github/scripts/listings.json",
}
NEW_GRAD_BOARD_DATES = {"greenhouse": "first_published", "lever": "createdAt", "ashby": "publishedAt"}
NEW_GRAD_BOARD_PREFIX = "new_grad:"
NEW_GRAD_CATEGORIES = frozenset({"hardware", "quant", "software", "ai/ml/data", "product"})
NEW_GRAD_TITLE = re.compile(
    r"\b(?:(?:new|university|recent|college)[\s‐‑–—-]+grad(?:uate)?s?|early[\s‐‑–—-]+(?:career|talent)"
    r"|entry[\s‐‑–—-]+level|class\s+of\s+20\d{2})\b", re.I)
NEW_GRAD_EXCLUDED_TITLE = re.compile(
    r"\b(?:intern|internship|co[\s‐‑–—-]?op|co[\s‐‑–—-]?operative|senior|sr|staff|principal|lead|manager"
    r"|director|mid[\s‐‑–—-]?level|p\.?h\.?d|m\.?b\.?a)s?\b", re.I)
# "Engineer 2" needs experience. "Engineer 1/2" is open to new grads, so a title that also names level 1 stays.
ABOVE_ENTRY_LEVEL = re.compile(
    r"\b(?:engineer|engineering|developer|scientist|analyst|designer|technician|programmer|administrator|architect"
    r"|specialist|consultant|researcher|associate|level),?\s+(?:level\s+)?(?:[2-9]|ii|iii|iv|v)\b", re.I)
ENTRY_LEVEL_NUMBER = re.compile(r"\b(?:1|i)\b", re.I)
# Associate product manager is a new grad role, not a management one.
PRODUCT_MANAGER = re.compile(r"\b(associate\s+)?(?:technical\s+)?product\s+managers?\b", re.I)

# Internships only open to graduate students. The site applies the same rule in site/src/lib/classify.ts,
# and both are tested against site/src/lib/graduate-titles.json.
GRADUATE_TITLE = re.compile(r"\b(?:ph\.?d|doctoral|master['’]?s|m\.?s\.?|mba|graduate)\b", re.I)
UNDERGRADUATE_TITLE = re.compile(r"\b(?:b\.?s|bachelor['’]?s?|under-?graduates?|undergrads?)\b", re.I)
NOT_A_GRADUATE_DEGREE = re.compile(
    r"\b(?:new|recent|college|university)[\s-]+graduate\b"
    # "Intern - Canton, MS" is a place in Mississippi. "Engineer Intern, MS" is a degree.
    r"|[-–—(]\s*(?!(?:[\w.]+ )*(?:interns?|internship|co-?op)\b)[a-z.]+(?: [a-z.]+)?, ms\b", re.I)

# SimplifyJobs sometimes lists a job under a longer category name.
SIMPLIFY_CATEGORY_NAMES = {
    "software engineering": "Software", "data science, ai & machine learning": "AI/ML/Data",
    "product management": "Product", "hardware engineering": "Hardware", "quantitative finance": "Quant",
}
SIMPLIFY_CATEGORIES = frozenset({"software", "ai/ml/data", "hardware", "quant", "product", "other", ""})

HACKEDRICO_URL = "https://raw.githubusercontent.com/HackedRico/2027-cyber-jobs/main/listings.json"

HEADERS = {"User-Agent": "internship-watcher/1.0 (personal job alert script)"}
TIMEOUT = 20


# ---------------------------------------------------------------- utilities

@lru_cache(maxsize=None)
def _keyword_regex(keywords):
    """Whole-word match (optional plural s), so "intern" skips "International"
    and "sales" skips "Salesforce"."""
    parts = [re.escape(k.strip().lower()) for k in keywords if k.strip()]
    return re.compile(r"(?<!\w)(?:" + "|".join(parts) + r")s?(?!\w)") if parts else None


_DASHES = re.compile("[\u2010-\u2014]")


def matches(title: str | None, include_kw, exclude_kw) -> bool:
    t = _DASHES.sub("-", (title or "").lower())
    include, exclude = _keyword_regex(tuple(include_kw)), _keyword_regex(tuple(exclude_kw))
    if include is None or not include.search(t):
        return False
    return exclude is None or not exclude.search(t)


SOURCE_HEALTH = {}
NOT_MODIFIED = object()  # a conditional fetch found the feed unchanged
FULL_FETCH_INTERVAL = 3600  # always refetch in full at least hourly as a safety net


def _retry_after_seconds(value):
    """Seconds to wait from a Retry-After header (delta or HTTP date), capped; None if absent/invalid."""
    if value is None:
        return None
    try:
        return min(max(0, float(value)), MAX_RETRY_AFTER)
    except (TypeError, ValueError):
        try:
            return min(max(0, parsedate_to_datetime(value).timestamp() - time.time()), MAX_RETRY_AFTER)
        except (TypeError, ValueError, OverflowError):
            return None


def fetch(url, as_text=False, etag=None, track_etag=False, post_json=None, retries=3):
    """GET with retries. With `etag`, sends If-None-Match and returns
    NOT_MODIFIED on HTTP 304. With `track_etag`, the response ETag is kept
    in the source record for the next run."""
    previous = {key: value for key, value in SOURCE_HEALTH.get(url, {}).items()
                if key not in ("raw_postings", "raw_scan_at")}
    headers = {**HEADERS, **({"If-None-Match": etag} if etag else {})}
    for attempt in range(retries):
        try:
            r = (requests.post(url, headers=headers, timeout=TIMEOUT, json=post_json)
                 if post_json is not None else requests.get(url, headers=headers, timeout=TIMEOUT))
            is_workday = post_json is not None and (urlparse(url).hostname or "").endswith(".myworkdayjobs.com")
            cloudflare = (is_workday and "cloudflare" in str(r.headers.get("Server", "")).lower()
                          and "html" in str(r.headers.get("Content-Type", "")).lower())
            if is_workday and (r.status_code == 429 or cloudflare):
                retry = r.headers.get("Retry-After", "0")
                try:
                    retry_at = time.time() + min(max(0, float(retry)), WORKDAY_MAX_RETRY_AFTER)
                except (ValueError, TypeError):
                    try:
                        retry_at = min(parsedate_to_datetime(retry).timestamp(), time.time() + WORKDAY_MAX_RETRY_AFTER)
                    except (ValueError, TypeError, OverflowError):
                        retry_at = time.time()
                SOURCE_HEALTH[url] = {**previous, "ok": False, "skipped": True,
                                      "error": f"HTTP {r.status_code}" if r.status_code == 429 else "Cloudflare block",
                                      "retry_at": retry_at}
                return None
            if r.status_code == 304 and etag:
                SOURCE_HEALTH[url] = {**previous, "ok": True, "last_success": time.time()}
                return NOT_MODIFIED
            if r.status_code == 200:
                result = r.text if as_text else r.json()
                record = {"ok": True, "last_success": time.time()}
                new_etag = r.headers.get("ETag") if track_etag else None
                if isinstance(new_etag, str):
                    record["etag"] = new_etag
                SOURCE_HEALTH[url] = record
                return result
            error = f"HTTP {r.status_code}"
            if r.status_code != 429 and r.status_code < 500:
                break
            wait = _retry_after_seconds(r.headers.get("Retry-After")) if r.status_code in (429, 503) else None
        except (requests.RequestException, ValueError) as exc:
            error = type(exc).__name__
            wait = None
        if attempt < retries - 1:
            time.sleep(wait if wait is not None else 2 ** attempt)
    SOURCE_HEALTH[url] = {**previous, "ok": False, "error": error}
    print(f"  [warn] {url} -> {error}")
    return None


def get(url, etag=None, track_etag=False):
    if etag or track_etag:
        return fetch(url, etag=etag, track_etag=track_etag)
    return fetch(url)


def get_text(url):
    return fetch(url, as_text=True)


def company_matches(company: str, keywords) -> bool:
    """Word-boundary keyword match, so "unity" hits "Unity" but not
    "Ivy Tech Community College", and "arm" not "Farmers"."""
    c = company.lower()
    return any(re.search(rf"\b{re.escape(k.lower())}\b", c) for k in keywords)


# "City, ST" with a US state code (no overlap with Canadian provinces), "City, State",
# an explicit USA mention, or the city names SimplifyJobs shortens to "NYC" and "SF".
# The (?=\W|$) stops ", IN" from matching ", India".
_US_HINT = re.compile(
    r"\b(?:usa|u\.s\.|united states|new mexico|nyc|sf)\b|,\s*(?:"
    r"AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|"
    r"MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|"
    r"WA|WV|WI|WY|DC|"
    r"Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|"
    r"Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|"
    r"Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|"
    r"New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|"
    r"South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|"
    r"Wisconsin|Wyoming)(?=\W|$)", re.IGNORECASE)
# Uppercase only, so the word "us" doesn't count.
_US_CODE = re.compile(r"\b(?:US|U\.S\.?)(?!\w)")
# Uppercase country codes some Workday boards use ("SGP - Woodlands", "Penang,MYS").
# Left out because US listings use them as words: AND, ARE, AUS (Austin), COL, EST, IND, MAR, PER.
_FOREIGN_CODE = re.compile(
    r"\b(?:CAN|MEX|BRA|ARG|CHL|CRI|GBR|IRL|FRA|DEU|NLD|BEL|LUX|CHE|AUT|ITA|ESP|PRT|DNK|SWE|NOR|FIN|"
    r"POL|CZE|SVK|HUN|ROU|BGR|SRB|HRV|SVN|GRC|TUR|UKR|ISR|SAU|QAT|EGY|TUN|ZAF|SGP|MYS|TWN|CHN|HKG|"
    r"JPN|KOR|THA|VNM|PHL|IDN|NZL)\b")


@lru_cache(maxsize=None)
def _location_regex(patterns):
    return re.compile(r"\b(?:" + "|".join(re.escape(p.lower()) for p in patterns) + r")\b") if patterns else None


def location_excluded(location: str, patterns) -> bool:
    """True if the location names an excluded country/city. Word-boundary
    match so "india" doesn't hit "Indianapolis, IN", and anything carrying
    a US state or the US itself survives ("Dublin, OH" vs "Dublin"). Unknown/
    empty locations are kept — better a stray ping than a missed posting."""
    location = location or ""
    excluded = _location_regex(tuple(patterns))
    if excluded is None or not (excluded.search(location.lower()) or _FOREIGN_CODE.search(location)):
        return False
    return not (_US_HINT.search(location) or _US_CODE.search(location))


# ------------------------------------------------------------- ATS fetchers

def source_items(url, key=None, etag=None, track_etag=False, *, allow_bad_rows=False) -> Any:
    """The feed's rows, or NOT_MODIFIED when an ETag was sent and nothing changed."""
    previous = dict(SOURCE_HEALTH.get(url, {}))
    data = get(url, etag=etag, track_etag=track_etag) if (etag or track_etag) else get(url)
    if data is NOT_MODIFIED:
        return NOT_MODIFIED
    if data is None:
        return []
    items = feed_items(data, key, allow_bad_rows=allow_bad_rows)
    if items is None:
        SOURCE_HEALTH[url] = {**previous, "ok": False, "error": "Unexpected feed schema"}
        return []
    if SOURCE_HEALTH.get(url, {}).get("ok"):
        SOURCE_HEALTH[url]["raw_postings"] = len(items)
    return items


def _fetch_direct_board(ats, board, title_field, location_fields, url_fields, *, include_new_grad=False):
    url = board_url(ats, board)
    items = source_items(url, BOARD_APIS[ats]["key"], allow_bad_rows=True)
    jobs = []
    for row in items:
        try:
            if not isinstance(row, dict) or not valid_posting_id(row.get("id")):
                raise ValueError("Invalid board ID")
            location = row.get(location_fields[0])
            if len(location_fields) == 2 and location is not None:
                if not isinstance(location, dict):
                    raise ValueError("Invalid board location")
                location = location.get(location_fields[1])
            links = [board_text(row.get(field)) for field in url_fields]
            link = next((link for link in links if link), "")
            if "%00" in link:
                raise ValueError("Invalid board URL")
            job = {"id": f"{ats}:{board}:{row['id']}",
                   "title": board_text(row.get(title_field)),
                   "location": board_text(location), "url": link,
                   **({"posted_at": row["publishedAt"]} if ats == "ashby"
                      and isinstance(row.get("publishedAt"), str) else {})}
            if include_new_grad and new_grad_board_title(job["title"]):
                date = row.get(NEW_GRAD_BOARD_DATES[ats])
                # Lever records creation in milliseconds when the board supplies it.
                if ats == "lever" and isinstance(date, (int, float)) and not isinstance(date, bool):
                    try:
                        date = date / 1000
                    except OverflowError:
                        date = None
                job["new_grad_posted_at"] = date
            jobs.append(job)
        except ValueError:
            SOURCE_HEALTH[url] = {**SOURCE_HEALTH.get(url, {}), "ok": False, "alert_only": True,
                                  "error": "Malformed board posting"}
    return jobs


def fetch_greenhouse(board: str, *, include_new_grad=False):
    """Greenhouse public board API."""
    return _fetch_direct_board("greenhouse", board, "title", ("location", "name"), ("absolute_url",),
                               include_new_grad=include_new_grad)


def fetch_lever(org: str, *, include_new_grad=False):
    """Lever public postings API."""
    return _fetch_direct_board("lever", org, "text", ("categories", "location"), ("hostedUrl",),
                               include_new_grad=include_new_grad)


def fetch_ashby(org: str, *, include_new_grad=False):
    """Ashby public job-board API."""
    return _fetch_direct_board("ashby", org, "title", ("location",), ("jobUrl", "applyUrl"),
                               include_new_grad=include_new_grad)


SMARTRECRUITERS_PAGE_SIZE = 100
SMARTRECRUITERS_MAX_PAGES = 10


def _smartrecruiters_page(url, search, offset):
    response = requests.get(url, headers=HEADERS, timeout=TIMEOUT, allow_redirects=False,
                            params={"q": search, "limit": SMARTRECRUITERS_PAGE_SIZE, "offset": offset})
    if response.status_code != 200:
        raise ValueError(f"HTTP {response.status_code}")
    data = response.json()
    items = feed_items(data, "content")
    total = data.get("totalFound") if isinstance(data, dict) else None
    if (items is None or type(total) is not int or total < 0
            or any(not isinstance(job["id"], str) or not re.fullmatch(r"[0-9]{1,32}", job["id"])
                   or not isinstance(job.get("name"), str) for job in items)):
        raise ValueError("Unexpected feed schema")
    return items, total


def fetch_smartrecruiters(company_id: str):
    """Read bounded internship searches and record health for the whole board."""
    url = board_url("smartrecruiters", company_id)
    public_url = f"https://jobs.smartrecruiters.com/{quote(company_id, safe='')}"
    jobs = {}
    truncated = False
    all_searches_empty = True
    try:
        for search in ("intern", "co-op"):
            seen = set()
            highest_total = 0
            for page in range(SMARTRECRUITERS_MAX_PAGES):
                offset = page * SMARTRECRUITERS_PAGE_SIZE
                items, total = _smartrecruiters_page(url, search, offset)
                if page and total != highest_total:
                    truncated = True
                highest_total = max(highest_total, total)
                for job in items:
                    posting_id = job["id"]
                    seen.add(posting_id)
                    location = job.get("location")
                    location = location if isinstance(location, dict) else {}
                    place = location.get("fullLocation")
                    if isinstance(place, str):
                        parts = place.split(",")
                        nonempty_parts = [part.strip() for part in parts if part.strip()]
                        if len(nonempty_parts) < len(parts):
                            place = ", ".join(nonempty_parts)
                    if not isinstance(place, str) or not place:
                        place = ", ".join(str(location[key]) for key in ("city", "region", "country")
                                          if location.get(key))
                    if location.get("remote") is True:
                        place = f"{place}, Remote" if place else "Remote"
                    jobs.setdefault(posting_id, {
                        "id": f"smartrecruiters:{company_id}:{posting_id}",
                        "title": job["name"],
                        "location": place,
                        "url": f"{public_url}/{quote(posting_id, safe='')}",
                        **({"posted_at": job["releasedDate"]} if isinstance(job.get("releasedDate"), str) else {}),
                    })
                if offset + len(items) >= total or len(items) < SMARTRECRUITERS_PAGE_SIZE:
                    break
            truncated = truncated or len(seen) < highest_total
            all_searches_empty = all_searches_empty and highest_total == 0
    except (requests.RequestException, ValueError) as exc:
        error = type(exc).__name__ if isinstance(exc, requests.RequestException) else str(exc)
        SOURCE_HEALTH[url] = {**SOURCE_HEALTH.get(url, {}), "ok": False, "error": error}
        print(f"  [warn] {url} -> {error}")
        return []
    SOURCE_HEALTH[url] = {"ok": True, "last_success": time.time(),
                          "raw_postings": len(jobs)}
    # An unknown company ID can return two successful empty searches.
    if truncated or all_searches_empty:
        SOURCE_HEALTH[url]["truncated"] = True
    return list(jobs.values())


def fetch_oracle(board: str):
    url = board_url("oracle", board)
    result = oracle_boards.scan(board)
    if result.error:
        SOURCE_HEALTH[url] = {**SOURCE_HEALTH.get(url, {}), "ok": False,
                              "alert_only": True, "error": result.error}
        print(f"  [warn] {url} -> {result.error}")
    else:
        SOURCE_HEALTH[url] = {"ok": True, "last_success": time.time(),
                              "raw_postings": len(result.jobs), "truncated": not result.complete}
    return result.jobs


WORKDAY_PAGE_SIZE = 20
WORKDAY_MAX_PAGES = 2
WORKDAY_INTERVAL = 3600
MAX_RETRY_AFTER = 10  # cap a server-supplied Retry-After on ordinary fetches; keeps a mass 429 inside the 15-minute job timeout (24 threads)
WORKDAY_MAX_RETRY_AFTER = 6 * 3600  # cap a server-supplied Retry-After
LAPTOP_RESULTS_URL = "workday:laptop-results"
WORKDAY_RESULTS_LOADER: Callable[[list[str]], dict[str, Any] | UnchangedResults] | None = None


def workday_posted_date(value, now=None):
    """Approximate Workday's relative date in UTC; unknown text stays unset."""
    if not isinstance(value, str):
        return None
    value = value.strip().lower()
    days = 0 if value in ("posted today", "today") else 1 if value in ("posted yesterday", "yesterday") else None
    match = re.fullmatch(r"(?:posted )?(\d+)\+? days? ago", value)
    if match:
        days = int(match.group(1))
    if days is None or days > 365000:
        return None
    try:
        return ((now or datetime.now(timezone.utc)) - timedelta(days=days)).date().isoformat()
    except (OverflowError, ValueError):
        return None


def fetch_workday(board, max_pages=WORKDAY_MAX_PAGES, page_delay=0.3, *,
                  workday_facets=None, workday_searches=None, deadline=float("inf"), stop=lambda: False):
    """Fetch up to max_pages per search and return the union of listings.

    `stop` is checked before every request, so a block found on one board also ends the others."""
    url = board_url("workday", board)
    previous = {k: v for k, v in SOURCE_HEALTH.get(url, {}).items()
                if k not in ("truncated", "skipped", "error")}
    jobs = {}
    success = None
    # Exhausting a configured search cannot establish absence from the default search.
    truncated = bool(workday_facets or workday_searches)
    raw_postings = 0
    quarantined = set()
    for index, search in enumerate(workday_searches or [{"search_text": "intern"}]):
        if index:
            time.sleep(page_delay)
        SOURCE_HEALTH[url] = dict(previous)
        result = _fetch_workday_search(board, url, search["search_text"],
                                       search.get("facets", workday_facets), max_pages, page_delay,
                                       previous, deadline, quarantined, stop)
        if result is None:
            failure = SOURCE_HEALTH[url]
            if failure.get("skipped") or time.monotonic() >= deadline or stop():
                return []
            if workday_searches:
                print(f"  [warn] {url} -> Workday search {index + 1}: {failure['error']}")
            truncated = True
            continue
        success = SOURCE_HEALTH[url]
        found, search_truncated, raw_total = result
        truncated = truncated or search_truncated
        raw_postings += raw_total
        for job in found:
            jobs.setdefault(job["id"], job)
    if success is None:
        return []
    SOURCE_HEALTH[url] = {**success, "raw_postings": raw_postings}
    if truncated or quarantined:
        SOURCE_HEALTH[url]["truncated"] = True
    if quarantined:
        SOURCE_HEALTH[url]["quarantined_ids"] = quarantined
    return list(jobs.values())


def _fetch_workday_search(board, url, search_text, facets, max_pages, page_delay, previous, deadline, quarantined,
                          stop):
    tenant, site, host = board.split("/")
    jobs = []
    paths = set()
    total = 0  # set by the first page
    raw_postings = 0
    total_grew = False
    for page in range(max_pages):
        if time.monotonic() >= deadline:
            SOURCE_HEALTH[url] = {**previous, "ok": False, "error": "Workday board deadline exceeded"}
            return None
        if stop():
            SOURCE_HEALTH[url] = {**previous, "ok": False, "error": "Skipped after Workday block"}
            return None
        offset = page * WORKDAY_PAGE_SIZE
        data = fetch(url, post_json={"appliedFacets": facets or {}, "limit": WORKDAY_PAGE_SIZE,
                                     "offset": offset, "searchText": search_text}, retries=1)
        if data is None:
            SOURCE_HEALTH[url] = {**previous, **SOURCE_HEALTH[url], "ok": False, "error": SOURCE_HEALTH[url].get("error", "Request failed")}
            return None
        if (not isinstance(data, dict) or not isinstance(data.get("jobPostings"), list)
                or (page == 0 and (type(data.get("total")) is not int or data["total"] < 0))):
            SOURCE_HEALTH[url] = {**previous, "ok": False, "error": "Unexpected feed schema"}
            return None
        if page == 0:
            total = data["total"]
        elif type(data.get("total")) is int and data["total"] > total:
            # Later pages often report 0, but a higher total means jobs were added mid-scan.
            total_grew = True
        items = data["jobPostings"]
        raw_postings += len(items)
        valid = [j for j in items if isinstance(j, dict) and isinstance(j.get("title"), str)
                 and isinstance(j.get("externalPath"), str)
                 and re.fullmatch(r"/job/[^?#\s]+", j["externalPath"])
                 and isinstance(j.get("locationsText"), str)
                 and (j.get("postedOn") is None or isinstance(j.get("postedOn"), str))]
        usable = []
        for j in valid:
            if any(INVALID_DB_TEXT.search(j.get(field) or "")
                   for field in ("externalPath", "title", "locationsText", "postedOn")):
                quarantined.add(f"workday:{board}:{j['externalPath']}")
            else:
                usable.append(j)
        valid = usable
        if valid and all(j["externalPath"] in paths for j in valid):
            SOURCE_HEALTH[url] = {**previous, "ok": False, "error": "Repeated pagination page"}
            return None
        for j in valid:
            path = j["externalPath"]
            if path in paths:
                continue
            paths.add(path)
            jobs.append({"id": f"workday:{board}:{path}", "title": j["title"],
                         "location": j["locationsText"],
                         "url": canonical_url(f"https://{tenant}.{host}.myworkdayjobs.com/{site}{path}"),
                         "posted_date": workday_posted_date(j.get("postedOn"))})
        if len(items) < WORKDAY_PAGE_SIZE or offset + len(items) >= total:
            # An empty search is not proof of removal (a facet may have been retired).
            return jobs, total_grew or total == 0 or len(paths) < total, raw_postings
        if page + 1 == max_pages:
            return jobs, True, raw_postings
        time.sleep(page_delay)
    return jobs, False, raw_postings

ATS_FETCHERS = {
    "workday": fetch_workday,
    "greenhouse": fetch_greenhouse,
    "lever": fetch_lever,
    "ashby": fetch_ashby,
    "smartrecruiters": fetch_smartrecruiters,
    "oracle": fetch_oracle,
}


def _filter_digest(cfg):
    """Changes whenever a setting that affects which listings match changes,
    which invalidates the cached ETag."""
    keys = ("simplify", "include_keywords", "exclude_keywords", "title_exclude", "exclude_locations",
            "terms", "keep_unknown_terms")
    blob = json.dumps({k: cfg.get(k) for k in keys}, sort_keys=True)
    return hashlib.sha256(blob.encode()).hexdigest()[:16]


class FeedJobs(list):
    """Filtered jobs and, when complete, IDs present before filtering."""
    def __init__(self, jobs=(), present_ids=None, inactive_ids=None, title_excluded_ids=None, *,
                 aged_jobs=(), posting_links=()):
        super().__init__(jobs)
        self.present_ids = present_ids
        self.inactive_ids = inactive_ids or set()
        self.title_excluded_ids = title_excluded_ids or set()
        self.aged_jobs = aged_jobs
        self.posting_links = posting_links


def title_excluded(title, cfg):
    return any(re.search(pattern, title or "", re.IGNORECASE)
               for pattern in cfg.get("title_exclude", []))


def new_grad_title_excluded(title):
    if any(match[1] for match in PRODUCT_MANAGER.finditer(title)) or NEW_GRAD_TITLE.search(title):
        title = PRODUCT_MANAGER.sub(" ", title)
    return bool(NEW_GRAD_EXCLUDED_TITLE.search(title)
                or (ABOVE_ENTRY_LEVEL.search(title) and not ENTRY_LEVEL_NUMBER.search(title)))


def new_grad_board_title(title):
    return bool(NEW_GRAD_TITLE.search(title or "") and not new_grad_title_excluded(title))


def graduate_only(title):
    title = title or ""
    return bool(GRADUATE_TITLE.search(NOT_A_GRADUATE_DEGREE.sub(" ", title)) and not UNDERGRADUATE_TITLE.search(title))


def graduate_only_listing(item):
    """SimplifyJobs lists the degrees a job accepts. An empty list means unknown."""
    degrees = item.get("degrees")
    if not isinstance(degrees, list) or not degrees or UNDERGRADUATE_TITLE.search(item.get("title") or ""):
        return False
    return not any(str(degree).strip().lower() in ("bachelor's", "associate's") for degree in degrees)


def internship_excluded(title, cfg):
    return title_excluded(title, cfg) or graduate_only(title)


def listing_matches(job, cfg):
    title = job["title"]
    if title_excluded(title, cfg) or location_excluded(job.get("location", ""), cfg.get("exclude_locations", [])):
        return False
    exclude = cfg.get("exclude_keywords", [])
    if job.get("kind") == "new_grad":
        blocked = _keyword_regex(tuple(exclude))
        return (bool(title and title != "Untitled") and not new_grad_title_excluded(title)
                and not (blocked and blocked.search(title.lower())))
    if graduate_only(title):
        return False
    terms = cfg.get("terms", cfg.get("simplify", {}).get("terms", []))
    include = cfg.get("include_keywords", ["intern"])
    if job.get("feed") == "usajobs" and matches("intern", include, []):
        include = [*include, "student trainee"]
    return matches(title, include, exclude) and term_matches(job, terms, cfg.get("keep_unknown_terms", True))


def board_roles(cfg):
    return _keyword_regex(tuple(role for channel in cfg.get("alert_channels", []) for role in channel.get("roles", [])))


def _excluded_feed_ids(items, source, cfg):
    drop = ((lambda item: title_excluded(item.get("title"), cfg)) if source in NEW_GRAD_FEED_SOURCES else
            (lambda item: internship_excluded(item.get("title"), cfg) or graduate_only_listing(item)))
    excluded, kept = set(), set()
    for item in items:
        if (not isinstance(item, dict) or item.get("active") is not True
                or type(item.get("id")) not in (str, int)):
            continue
        job_id = f"{source}:{item['id']}"
        (excluded if drop(item) else kept).add(job_id)
    return excluded - kept


def _valid_feed_status(item):
    return (isinstance(item, dict) and valid_posting_id(item.get("id"))
            and type(item.get("active")) is bool
            and type(item.get("is_visible", True)) is bool)


def _feed_status_ids(items, source):
    # Hidden is not inactive. A positive sighting wins if a feed repeats an ID.
    present, inactive = set(), set()
    for item in items:
        if not _valid_feed_status(item):
            return None, None  # ambiguous snapshot: do not advance closure timers
        target = present if item["active"] else inactive
        target.add(f"{source}:{item['id']}")
    return present, inactive - present


def _feed_status_snapshot(items, source, url):
    valid = [item for item in items if _valid_json_feed_row(item, source)]
    if len(valid) != len(items):
        SOURCE_HEALTH[url] = {**SOURCE_HEALTH.get(url, {}), "ok": False,
                              "alert_only": True, "error": "Malformed feed listing"}
        return valid, None, None
    present, inactive = _feed_status_ids(valid, source)
    return valid, present, inactive


def _valid_json_feed_row(item, source):
    if not _valid_feed_status(item):
        return False
    for field in ("company_name", "title", "url"):
        value = item.get(field, "")
        if not isinstance(value, str) or INVALID_DB_TEXT.search(value):
            return False
    label = item.get("category" if source in ("simplify", "simplify_new_grad") else "season")
    if label is not None and (not isinstance(label, str) or INVALID_DB_TEXT.search(label)):
        return False
    for field in ("locations", "terms"):
        values = item.get(field, [])
        if not isinstance(values, list) or any(not isinstance(value, str) or INVALID_DB_TEXT.search(value)
                                                for value in values):
            return False
    degrees = item.get("degrees")
    if source == "simplify_new_grad" and degrees is not None and (
        not isinstance(degrees, list) or not all(isinstance(degree, str) for degree in degrees)
    ):
        return False
    date = item.get("date_posted")
    if date is not None and (type(date) not in (int, float) or not float("-inf") < date < float("inf")):
        return False
    try:
        urlparse(item.get("url", ""))
    except ValueError:
        return False
    return True


def _read_json_feed(cfg, source, url, *, track_etag=False):
    record = SOURCE_HEALTH.get(url, {})
    if track_etag:
        digest = _filter_digest(cfg)
        cached = (record.get("ok") and record.get("etag")
                  and record.get("filter_digest") == digest
                  and time.time() - record.get("full_fetch", 0) < FULL_FETCH_INTERVAL)
        data = source_items(url, etag=record["etag"] if cached else None, track_etag=True,
                            allow_bad_rows=True)
    else:
        data = source_items(url, allow_bad_rows=True)
    if "raw_postings" in SOURCE_HEALTH.get(url, {}):
        SOURCE_HEALTH[url]["empty_grace_hours"] = 5
    if data is NOT_MODIFIED:
        return (), None, None

    data, present, inactive = _feed_status_snapshot(data, source, url)
    health = SOURCE_HEALTH.get(url, {})
    if source in NEW_GRAD_FEED_SOURCES:
        # Retention in the database also checks coverage of previously open IDs.
        size = len(present | inactive) if present is not None and inactive is not None else 0
        previous_size = record.get("raw_snapshot_size", 0)
        health = {**health, "alert_only": True, "raw_snapshot_size": previous_size}
        if health.get("ok"):
            if size * 2 < previous_size:
                health.update(ok=False, error="Short feed snapshot")
                present = inactive = None
            else:
                health["raw_snapshot_size"] = size
        SOURCE_HEALTH[url] = health
    if track_etag and health.get("ok") and health.get("etag"):
        SOURCE_HEALTH[url] = {**health, "filter_digest": digest, "full_fetch": time.time()}
    return data, present, inactive


def fetch_simplify(cfg, *, new_grad=False):
    """Read a SimplifyJobs list with the appropriate category and age rules."""
    sim = cfg.get("simplify", {})
    source = "simplify_new_grad" if new_grad else "simplify"
    url = NEW_GRAD_FEED_URLS[source] if new_grad else sim.get("url", SIMPLIFY_URL)
    data, present_ids, inactive_ids = _read_json_feed(cfg, source, url, track_etag=True)
    company_filter = [c.lower() for c in sim.get("company_keywords", [])]
    categories = NEW_GRAD_CATEGORIES if new_grad else {c.lower() for c in sim.get("include_categories", [])}
    category_roles = {name.lower(): _keyword_regex(tuple(words))
                      for name, words in sim.get("category_roles", {}).items() if words}
    category_exclude = {name.lower(): _keyword_regex(tuple(words))
                        for name, words in sim.get("category_exclude", {}).items() if words}
    roles = board_roles(cfg)
    unknown_categories = set()
    min_age_days = sim.get("max_age_days", 14)
    cutoff = time.time() - min_age_days * 86400

    out, aged = [], []
    for j in data:
        if j["active"] is not True or j.get("is_visible", True) is not True:
            continue
        company = j.get("company_name", "")
        category = (j.get("category") or "").strip()
        category = SIMPLIFY_CATEGORY_NAMES.get(category.lower(), category)
        by_company = not company_filter or company_matches(company, company_filter)
        by_category = category.lower() in categories
        if new_grad:
            degrees = j.get("degrees") or []
            if not by_category or (degrees and not any(d.strip().lower() == "bachelor's" for d in degrees)):
                continue
        elif graduate_only_listing(j):
            continue
        elif category.lower() not in SIMPLIFY_CATEGORIES | categories:
            # A new name must not hide real jobs, so the title decides until the name is added above.
            unknown_categories.add(category)
            if not (by_company or (roles and roles.search(j.get("title", "").lower()))):
                continue
        elif not (by_company or by_category):
            continue
        wanted = category_roles.get(category.lower())
        if not new_grad and not by_company and wanted and not wanted.search(j.get("title", "").lower()):
            continue  # pulled for its category, but the role is not one you want
        blocked = category_exclude.get(category.lower())
        if (new_grad or not by_company) and blocked and blocked.search(j.get("title", "").lower()):
            continue
        job = {
            "id": f"{source}:{j.get('id')}",
            "terms": j.get("terms", []),
            "company": company,
            "title": j.get("title", ""),
            "location": ", ".join(j.get("locations", [])[:3]),
            "url": j.get("url", ""),
            "category": category,
            "date_posted": j.get("date_posted"),
            "posted_at": j.get("date_posted"),
        }
        (aged if not new_grad and isinstance(j.get("date_posted"), (int, float))
         and j["date_posted"] < cutoff else out).append(job)
    if unknown_categories:
        print(f"SimplifyJobs has new category names: {', '.join(sorted(unknown_categories))}", file=sys.stderr)
    return FeedJobs(out, present_ids, inactive_ids, _excluded_feed_ids(data, source, cfg), aged_jobs=aged)


def vanshb03_terms(season, year):
    """The feed gives a bare season ("Fall"); label it like Simplify does so the
    season filter and the cross-source fingerprint treat both feeds alike."""
    names = [w.strip().title() for w in str(season or "").split("/") if w.strip()]
    return [f"{name} {year - 1 if name == 'Fall' else year}" for name in names]


def fetch_vanshb03(cfg, *, new_grad=False):
    """Read a vanshb03 list. Both feeds use go.vansh.nyc shortlinks."""
    feed = cfg.get("vanshb03", {})
    cutoff = time.time() - feed.get("max_age_days", 7) * 86400
    year = feed.get("year", 2027)
    out, aged = [], []
    source = "vanshb03_new_grad" if new_grad else "vanshb03"
    url = NEW_GRAD_FEED_URLS[source] if new_grad else feed.get("url", VANSHB03_URL)
    items, present_ids, inactive_ids = _read_json_feed(cfg, source, url)
    for j in items:
        if j["active"] is not True or j.get("is_visible", True) is not True:
            continue
        target = (aged if not new_grad and isinstance(j.get("date_posted"), (int, float))
                  and j["date_posted"] < cutoff else out)
        target.append({
            "id": f"{source}:{j.get('id')}",
            "terms": [] if new_grad else vanshb03_terms(j.get("season"), year),
            "company": j.get("company_name") or "",
            "title": j.get("title") or "",
            "location": ", ".join((j.get("locations") or [])[:3]),
            "url": j.get("url") or "",
            "date_posted": j.get("date_posted"),
            "posted_at": j.get("date_posted"),
        })
    posting_links = ()
    if not new_grad and workday_link_checks_enabled(cfg):
        posting_links = tuple({"id": f"vanshb03:{item['id']}", "url": clean_text(item["url"])}
                              for item in items if item.get("url"))
    return FeedJobs(out, present_ids, inactive_ids, _excluded_feed_ids(items, source, cfg),
                    aged_jobs=aged, posting_links=posting_links)


def _hackedrico_row(item):
    """The row with its job ID and first-added day, or None if its shape is wrong."""
    if not isinstance(item, dict):
        return None
    texts = [item.get(field) for field in ("company", "role", "location", "type", "url", "date_added")]
    # A closed row has an empty url and may keep the old link in last_url.
    last_url = item.get("last_url")
    texts.append("" if last_url is None else last_url)
    if (any(not isinstance(text, str) or INVALID_DB_TEXT.search(text) for text in texts)
            or not (item.get("closed") is None or type(item["closed"]) is bool)):
        return None
    try:
        added = datetime.strptime(item["date_added"], "%Y-%m-%d").replace(tzinfo=timezone.utc)
        link = clean_text(item["url"] or (last_url if item.get("closed") else ""))
        job_id = None
        if urlparse(link).scheme.lower() in ("http", "https"):
            key = canonical_url(link)
            # The list has no IDs. The database and site cap an ID at 512 characters.
            job_id = "hackedrico:" + (key if len(key) <= 500 else hashlib.sha256(key.encode()).hexdigest())
    except ValueError:
        return None
    return item, job_id, added


def fetch_hackedrico(cfg):
    """The internships in HackedRico/2027-cyber-jobs. The list has no season field."""
    feed = cfg.get("hackedrico", {})
    url = feed.get("url", HACKEDRICO_URL)
    items = source_items(url, allow_bad_rows=True)
    rows = [_hackedrico_row(item) for item in items]
    valid = [row for row in rows if row is not None]
    if len(valid) != len(rows):
        SOURCE_HEALTH[url] = {**SOURCE_HEALTH.get(url, {}), "ok": False,
                              "alert_only": True, "error": "Malformed feed listing"}
    interns = [row for row in valid if row[0]["type"] == "intern"]
    if "raw_postings" in SOURCE_HEALTH.get(url, {}):
        # Count internships only, so a list that stops labelling them shows as empty.
        SOURCE_HEALTH[url].update(raw_postings=len(interns), empty_grace_hours=5)

    cutoff = datetime.now(timezone.utc).date() - timedelta(days=feed.get("max_age_days", 14))
    present, inactive, excluded, kept = set(), set(), set(), set()
    out, aged = {}, {}
    for item, job_id, added in interns:
        if job_id is None:
            continue
        if item.get("closed"):
            inactive.add(job_id)
            continue
        present.add(job_id)
        (excluded if internship_excluded(item["role"], cfg) else kept).add(job_id)
        (aged if added.date() < cutoff else out)[job_id] = {
            "id": job_id,
            "terms": [],
            "company": item["company"],
            "title": item["role"],
            "location": item["location"],
            "url": item["url"],
            "date_posted": added.timestamp(),
        }
    complete = len(valid) == len(rows)
    return FeedJobs(list(out.values()), present if complete else None,
                    inactive - present if complete else None,
                    title_excluded_ids=excluded - kept, aged_jobs=list(aged.values()))


def fetch_usajobs(searches, cfg, started_at):
    """Collect USAJOBS searches already running alongside the other feeds."""
    postings = {}
    error = None
    for future in searches:
        rows, search_error = future.result()
        error = error or search_error
        for job_id, row in rows.items():
            # The searches can overlap. A later deadline keeps a live posting open.
            if job_id not in postings or row.closes_at > postings[job_id].closes_at:
                postings[job_id] = row

    roles = board_roles(cfg)
    now = time.time()
    present, inactive, jobs = set(), set(), []
    for row in postings.values():
        if row.closes_at <= now:
            inactive.add(row.id)
            continue
        present.add(row.id)
        title = row.internship_title(roles)
        if title:
            jobs.append({
                "id": row.id,
                "feed": "usajobs",
                "company": row.company,
                "title": title,
                "location": row.location,
                "url": f"https://www.usajobs.gov/job/{row.id.removeprefix('usajobs:')}",
                "date_posted": row.posted_at,
                "posted_at": row.posted_at,
            })

    record = {"ok": error is None, "last_attempt": started_at, "alert_only": True}
    if error:
        record["error"] = error
    else:
        record.update(raw_postings=len(jobs), empty_grace_hours=5)
    SOURCE_HEALTH[usajobs_feed.URL] = record
    return FeedJobs(jobs, present if not error else None, inactive if not error else None)


JOBRIGHT_MIN_ROWS_PER_REPO = 20

JOBRIGHT_HEADER = re.compile(r"^\s*\|\s*Company\s*\|\s*Job Title\s*\|")
JOBRIGHT_TABLE_END = re.compile(r"\s*<!--.*\bTABLE_END\b.*-->\s*")
JOBRIGHT_SEPARATOR = re.compile(r"\s*\|(?:\s*:?-+:?\s*\|)+\s*")
JOBRIGHT_ROW = re.compile(
    r"^\|\s*(?:\*\*\[(?P<company>.+?)\]\(.*?\)\*\*|↳)\s*"
    r"\|\s*\*\*\[(?P<title>.+?)\]\((?P<url>https://jobright\.ai/jobs/info/(?P<jid>[0-9a-f]+)\S*?)\)\*\*\s*"
    r"\|\s*(?P<location>.*?)\s*\|.*?\|\s*(?P<date>\w{3} \d{2})\s*\|"
)


def fetch_jobright(cfg):
    """Jobright/intern-list.com listings, published to their GitHub repos as
    markdown tables (one repo per category, rolling window of recent posts)."""
    jr = cfg.get("jobright", {})
    max_age_days = jr.get("max_age_days", 7)
    now = datetime.now(timezone.utc)

    out, aged = [], []
    present_ids = set()
    excluded_ids, kept_ids = set(), set()
    complete = True
    for repo in jr.get("repos", []):
        url = f"https://raw.githubusercontent.com/jobright-ai/{repo}/master/README.md"
        text = get_text(url)
        if text is None:
            complete = False
            continue
        company = None
        parsed_rows = 0
        repo_ids = set()
        malformed = False
        table_started = table_ended = False
        for line in text.splitlines():
            if JOBRIGHT_HEADER.match(line):
                table_started = True
                continue
            if JOBRIGHT_TABLE_END.fullmatch(line):
                table_ended = table_started
                continue
            m = JOBRIGHT_ROW.match(line)
            if not m:
                if ("jobright.ai/jobs/info/" in line
                        or (table_started and not table_ended and line.lstrip().startswith("|")
                            and not JOBRIGHT_SEPARATOR.fullmatch(line))):
                    malformed = True
                continue
            if not table_started or table_ended:
                malformed = True
            company = m["company"] or company  # ↳ rows inherit the company
            if not company or INVALID_DB_TEXT.search(company):
                malformed = True
                continue
            if any(INVALID_DB_TEXT.search(m[field]) for field in ("title", "location", "url")):
                malformed = True
                continue
            # "Jun 09" has no year: assume the most recent past occurrence
            try:
                posted = datetime.strptime(m["date"] + f" {now.year}", "%b %d %Y").replace(tzinfo=timezone.utc)
                if posted > now:
                    posted = posted.replace(year=now.year - 1)
                link = canonical_url(m["url"])
            except ValueError:
                malformed = True
                continue
            job_id = f"jobright:{m['jid']}"
            present_ids.add(job_id)
            (excluded_ids if internship_excluded(m["title"], cfg) else kept_ids).add(job_id)
            repo_ids.add(job_id)
            parsed_rows += 1
            target = aged if (now - posted).days > max_age_days else out
            target.append(
                {
                    "id": job_id,
                    "company": company,
                    "title": m["title"],
                    "location": m["location"],
                    "url": link,
                    "date_posted": posted.timestamp(),
                    "posted_at": posted.timestamp(),
                }
            )
        if not table_ended or malformed or len(repo_ids) < JOBRIGHT_MIN_ROWS_PER_REPO or len(repo_ids) != parsed_rows:
            complete = False
            error = (f"Incomplete Jobright snapshot ({len(repo_ids)} distinct valid rows)"
                     if parsed_rows else "No parseable Jobright rows")
            SOURCE_HEALTH[url] = {**SOURCE_HEALTH.get(url, {}), "ok": False,
                                  "alert_only": True, "error": error}
    return FeedJobs(out, present_ids if complete else None, title_excluded_ids=excluded_ids - kept_ids, aged_jobs=aged)


# --------------------------------------------------------------- discovery

class DiscoveredJobs(list):
    """Filtered jobs plus successful board snapshots, before filtering."""
    def __init__(self, jobs, boards, feeds=None, workday_checks=None, workday_checked_at=None,
                 feed_present_ids=None, feed_inactive_ids=None, feed_title_excluded_ids=None,
                 jobright_checks=None, *, link_checks=None, workday_link_feed_jobs=(),
                 aged_feed_jobs=(), unchanged_sources=frozenset()):
        super().__init__(jobs)
        self.boards = boards
        self.feeds = feeds or set()
        self.workday_checks = workday_checks or {}
        self.workday_checked_at = workday_checked_at
        self.feed_present_ids = feed_present_ids or {}
        self.feed_inactive_ids = feed_inactive_ids or {}
        self.feed_title_excluded_ids = feed_title_excluded_ids or {}
        self.jobright_checks = jobright_checks or {}
        self.link_checks = link_checks or {}
        self.workday_link_feed_jobs = workday_link_feed_jobs
        self.aged_feed_jobs = aged_feed_jobs
        self.unchanged_sources = unchanged_sources


def discover(cfg):
    if not cfg.get("usajobs", {}).get("enabled", True):
        return _discover(cfg)
    email = os.getenv("USAJOBS_EMAIL", "").strip()
    key = os.getenv("USAJOBS_API_KEY", "").strip()
    if not email or not key:
        return _discover(cfg)
    now = time.time()
    last_attempt = SOURCE_HEALTH.get(usajobs_feed.URL, {}).get("last_attempt")
    if type(last_attempt) in (int, float) and 0 <= now - last_attempt < usajobs_feed.READ_INTERVAL:
        return _discover(cfg, unchanged_sources=frozenset({usajobs_feed.URL}))
    with ThreadPoolExecutor(max_workers=len(usajobs_feed.SEARCHES)) as executor:
        searches = [executor.submit(usajobs_feed.search, title, email, key) for title in usajobs_feed.SEARCHES]
        return _discover(cfg, usajobs_searches=searches, usajobs_started_at=now)


def _discover(cfg, *, usajobs_searches=(), usajobs_started_at=0.0, unchanged_sources=frozenset()):
    jobs = []
    aged = []
    grad_jobs = []
    new_grad = cfg.get("new_grad", {})
    grads_enabled = new_grad.get("enabled", False)
    boards = {}
    feeds = set()
    workday_checks = {}
    feed_present_ids = {}
    feed_inactive_ids = {}
    feed_title_excluded_ids = {}
    def company_jobs(c):
        try:
            fetcher = ATS_FETCHERS[c["ats"]]
            board = company_board(c)
            if c["ats"] == "workday":
                return c, fetcher(board, max_pages=c.get("max_pages", WORKDAY_MAX_PAGES),
                                  workday_facets=c.get("workday_facets"),
                                  workday_searches=c.get("workday_searches"))
            if grads_enabled and c["ats"] in NEW_GRAD_BOARD_DATES:
                return c, fetcher(board, include_new_grad=True)
            return c, fetcher(board)
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            SOURCE_HEALTH[board_url(c["ats"], company_board(c))] = {
                "ok": False, "error": type(exc).__name__}
            return c, []

    companies = cfg.get("companies", [])
    workday = [c for c in companies if c["ats"] == "workday"]
    others = [c for c in companies if c["ats"] != "workday"]
    # pipeline.py sets WORKDAY_RESULTS_LOADER to read laptop results from Supabase.
    loader = WORKDAY_RESULTS_LOADER
    use_laptop = loader is not None
    jobright_enabled = cfg.get("jobright", {}).get("enabled", False)
    link_checks_enabled = workday_link_checks_enabled(cfg)
    laptop = None
    laptop_checked_at = None
    if use_laptop and (workday or jobright_enabled or link_checks_enabled):
        try:
            loaded = loader([company_board(c) for c in workday])
            if isinstance(loaded, UnchangedResults):
                unchanged_sources = unchanged_sources.union([LAPTOP_RESULTS_URL, *(
                    board_url("workday", company_board(c)) for c in workday
                )])
            else:
                laptop_checked_at = parse_fetched_at(loaded["fetched_at"])
                laptop = loaded
                SOURCE_HEALTH[LAPTOP_RESULTS_URL] = {"ok": True, "last_success": time.time()}
        except Exception as exc:  # a missing table, stale row or DB error only skips Workday
            print(f"[warn] Laptop Workday results unavailable: {type(exc).__name__}")
            previous_laptop = SOURCE_HEALTH.get(LAPTOP_RESULTS_URL, {})
            unavailable_since = (getattr(exc, "unavailable_since", None)
                                 or previous_laptop.get("laptop_unavailable_since")
                                 or time.time())
            SOURCE_HEALTH[LAPTOP_RESULTS_URL] = {
                "ok": False,
                "skipped": True,
                "error": "Laptop Workday results unavailable",
                "laptop_unavailable_since": unavailable_since,
                "alert_only": True,
            }
    blocked = False
    retry_at = max((SOURCE_HEALTH.get(board_url("workday", company_board(c)), {}).get("retry_at", 0) for c in workday), default=0)
    last_attempt = max((SOURCE_HEALTH.get(board_url("workday", company_board(c)), {}).get("last_attempt", 0) for c in workday), default=0)
    def workday_jobs(c):
        nonlocal blocked
        board = company_board(c)
        url = board_url("workday", board)
        previous = {k: v for k, v in SOURCE_HEALTH.get(url, {}).items() if k != "truncated"}
        now = time.time()
        if use_laptop:
            result = laptop["boards"].get(board) if laptop else None
            if result and result["ok"]:
                jobs = result["jobs"]
                truncated = (not jobs or bool(c.get("workday_facets") or c.get("workday_searches"))
                             or result.get("truncated", result.get("total", float("inf")) > len(jobs)))
                SOURCE_HEALTH[url] = {"ok": True, "last_success": now, "truncated": truncated}
                raw_postings = len(jobs) or result.get("total")
                if raw_postings is not None and laptop_checked_at is not None:
                    SOURCE_HEALTH[url].update(raw_postings=raw_postings,
                                              raw_scan_at=laptop_checked_at.timestamp())
                if result.get("truncated") is True:
                    workday_checks.update(result.get("checks", {}))
                return c, jobs
            SOURCE_HEALTH[url] = {**previous, "ok": False, "skipped": True,
                                  "error": "laptop results stale" if laptop is None else "laptop board skipped"}
            return c, []
        if blocked or now < retry_at or now - last_attempt < WORKDAY_INTERVAL:
            SOURCE_HEALTH[url] = {**previous, "ok": False, "skipped": True,
                                  "error": "Workday blocked" if blocked or now < retry_at else "Workday hourly throttle"}
            return c, []
        SOURCE_HEALTH[url] = {k: v for k, v in previous.items() if k not in ("skipped", "retry_at")}
        company, found = company_jobs(c)
        record = SOURCE_HEALTH[url]
        SOURCE_HEALTH[url] = {**record, "last_attempt": now}
        blocked = bool(record.get("skipped"))
        return company, found

    print(f"Checking {len(companies)} company boards...")
    with ThreadPoolExecutor(max_workers=24) as executor:
        other_results = list(executor.map(company_jobs, others))
    roles = board_roles(cfg)
    workday_results = [] if LAPTOP_RESULTS_URL in unchanged_sources else [workday_jobs(c) for c in workday]
    for company, found in other_results + workday_results:
        # Non-top boards are broad employers: keep only titles in a configured role.
        wanted = found if company.get("top", True) or roles is None else [
            j for j in found if roles.search((j.get("title") or "").lower())]
        jobs.extend({**j, "company": company["name"], "feed": "boards"} for j in wanted)
        key = company["ats"] + ":" + company_board(company)
        url = board_url(company["ats"], company_board(company))
        if SOURCE_HEALTH.get(url, {}).get("ok"):
            boards[key] = found
        if grads_enabled and company["ats"] in NEW_GRAD_BOARD_DATES:
            grad_board = [{**j, "id": NEW_GRAD_BOARD_PREFIX + j["id"], "kind": "new_grad",
                           "company": company["name"], "source": company["ats"], "feed": "boards",
                           "posted_at": j.get("new_grad_posted_at")}
                          for j in wanted if new_grad_board_title(j.get("title"))]
            grad_jobs.extend(grad_board)
            if key in boards:
                boards[NEW_GRAD_BOARD_PREFIX + key] = grad_board
    if boards:
        feeds.add("boards")
    link_checks = laptop.get("link_checks", {}) if laptop and link_checks_enabled else {}
    workday_link_feed_jobs = []
    feed_urls = {"simplify": SIMPLIFY_URL, "vanshb03": VANSHB03_URL, "hackedrico": HACKEDRICO_URL,
                 **NEW_GRAD_FEED_URLS}
    fetchers = [("simplify", fetch_simplify), ("vanshb03", fetch_vanshb03),
                ("hackedrico", fetch_hackedrico), ("jobright", fetch_jobright)]
    if grads_enabled:
        fetchers.extend([("simplify_new_grad", fetch_simplify), ("vanshb03_new_grad", fetch_vanshb03)])
    for name, fetcher in fetchers:
        grad = name in NEW_GRAD_FEED_SOURCES
        if grad or cfg.get(name, {}).get("enabled", name == "simplify"):
            try:
                before = dict(SOURCE_HEALTH)
                found = fetcher(cfg, new_grad=True) if grad else fetcher(cfg)
                if name == "vanshb03" and link_checks:
                    workday_link_feed_jobs = [link for link in getattr(found, "posting_links", ())
                                              if link["id"] in link_checks]
                if grad:
                    grad_jobs.extend({**j, "kind": "new_grad", "feed": name} for j in found)
                else:
                    jobs.extend({**j, "feed": name} for j in found)
                aged.extend({**j, "feed": name} for j in getattr(found, "aged_jobs", ()))
                if name == "jobright":
                    urls = [f"https://raw.githubusercontent.com/jobright-ai/{repo}/master/README.md"
                            for repo in cfg.get(name, {}).get("repos", [])]
                else:
                    urls = [feed_urls[name] if grad else cfg.get(name, {}).get("url", feed_urls[name])]
                if urls and all(SOURCE_HEALTH.get(url) is not before.get(url)
                                and SOURCE_HEALTH.get(url, {}).get("ok")
                                and not SOURCE_HEALTH.get(url, {}).get("skipped") for url in urls):
                    feeds.add(name)
                    present_ids = getattr(found, "present_ids", None)
                    if present_ids is not None:
                        feed_present_ids[name] = present_ids
                        feed_inactive_ids[name] = getattr(found, "inactive_ids", set())
                        feed_title_excluded_ids[name] = getattr(found, "title_excluded_ids", set())
            except (KeyError, TypeError, ValueError, AttributeError) as exc:
                key = feed_urls[name] if grad else name
                SOURCE_HEALTH[key] = {**(before.get(key, {}) if grad else {}), "ok": False,
                                      "error": type(exc).__name__, **({"alert_only": True} if grad else {})}
    if usajobs_searches:
        found = fetch_usajobs(usajobs_searches, cfg, usajobs_started_at)
        jobs.extend(found)
        if found.present_ids is not None:
            feeds.add("usajobs")
            feed_present_ids["usajobs"] = found.present_ids
            feed_inactive_ids["usajobs"] = found.inactive_ids
    def eligible(listings):
        for job in listings:
            try:
                job = clean_job(job)
                raw_terms = job.get("terms")
                if raw_terms is not None and (not isinstance(raw_terms, list) or any(not isinstance(t, str) for t in raw_terms)):
                    continue
                if listing_matches(job, cfg):
                    yield job
            except (KeyError, TypeError, ValueError, AttributeError):
                continue  # Retain raw source IDs for closure, but quarantine this listing.
    if grad_jobs:
        now = time.time()
        max_age_days = new_grad.get("max_age_days", DEFAULT_NEW_GRAD_MAX_AGE_DAYS)
        for job in grad_jobs:
            date = posted_at(job)
            # Unknown and old dates are eligible for existing IDs only.
            target = jobs if date is not None and 0 <= (now - date.timestamp()) / 86400 <= max_age_days else aged
            target.append(job)
    return DiscoveredJobs(eligible(jobs), boards, feeds, workday_checks, laptop_checked_at,
                          feed_present_ids=feed_present_ids, feed_inactive_ids=feed_inactive_ids,
                          feed_title_excluded_ids=feed_title_excluded_ids,
                          jobright_checks=laptop.get("jobright_checks") if laptop and jobright_enabled else None,
                          link_checks=link_checks, workday_link_feed_jobs=workday_link_feed_jobs,
                          aged_feed_jobs=list(eligible(aged)), unchanged_sources=unchanged_sources)
