#!/usr/bin/env python3
"""
Internship Watcher
------------------
Polls company boards and the SimplifyJobs and Jobright feeds, filters matching
internships, deduplicates against durable history, and queues delivery to
Discord and email.

Designed to run on a schedule (GitHub Actions cron, or local cron). Each run
checkpoints delivery and deduplication state for safe retries.
"""

import argparse
import hashlib
import json
import os
import re
import smtplib
import ssl
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta
from email.mime.text import MIMEText
from email.utils import parsedate_to_datetime
from functools import lru_cache
from pathlib import Path
from urllib.parse import quote, urlparse

import requests

from job_utils import (load_json, save_json, canonical_url, job_identity, clean_job,
                       fingerprint, term_matches, preference_matches)
from job_feeds import BOARD_APIS, INVALID_DB_TEXT, board_text, board_url, company_board, feed_items, valid_posting_id
from project_config import (DEFAULT_DEDUP_DAYS, DEFAULT_DISCORD_LIMIT, DEFAULT_MAX_DELIVERY_ATTEMPTS,
                            DEFAULT_SITE_EXPORT_DAYS, load_personal_webhooks,
                            notifications_enabled, validate_config)
from site_export import build_jobs_export
from source_health import (SOURCE_ALERT_AFTER, build_health,
                           health_summary, health_exit_code)
from workday_results import parse_fetched_at

ROOT = Path(__file__).parent
CONFIG_PATH = ROOT / "config.json"
SEEN_PATH = ROOT / "seen.json"
MSG_MAP_PATH = ROOT / "message_map.json"  # discord message id -> job
LEGACY_BOARDS_PATH = Path(__file__).with_name("legacy_board_sources.json")

SIMPLIFY_URL = (
    "https://raw.githubusercontent.com/SimplifyJobs/"
    "Summer2027-Internships/dev/.github/scripts/listings.json"
)

VANSHB03_URL = (
    "https://raw.githubusercontent.com/vanshb03/"
    "Summer2027-Internships/dev/.github/scripts/listings.json"
)

HEADERS = {"User-Agent": "internship-watcher/1.0 (personal job alert script)"}
TIMEOUT = 20


# ---------------------------------------------------------------- utilities

@lru_cache(maxsize=None)
def _keyword_regex(keywords):
    """Whole-word match (optional plural s), so "intern" skips "International"
    and "sales" skips "Salesforce"."""
    parts = [re.escape(k.strip().lower()) for k in keywords if k.strip()]
    return re.compile(r"(?<!\w)(?:" + "|".join(parts) + r")s?(?!\w)") if parts else None


def matches(title: str, include_kw, exclude_kw) -> bool:
    t = (title or "").lower()
    include, exclude = _keyword_regex(tuple(include_kw)), _keyword_regex(tuple(exclude_kw))
    if include is None or not include.search(t):
        return False
    return exclude is None or not exclude.search(t)


SOURCE_HEALTH = {}
SOURCE_ISSUE_LABEL = "source-down"
NOT_MODIFIED = object()  # a conditional fetch found the feed unchanged
CONDITIONAL_FETCH = True  # main() turns this off for dry runs so previews show the full feed
FULL_FETCH_INTERVAL = 3600  # always refetch in full at least hourly as a safety net


def _retry_after_seconds(value):
    """Seconds to wait from a Retry-After header (delta or HTTP date), capped; None if absent/invalid."""
    try:
        return min(max(0, float(value)), MAX_RETRY_AFTER) if value is not None else None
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
    a US state or USA survives ("Dublin, OH" vs "Dublin"). Unknown/
    empty locations are kept — better a stray ping than a missed posting."""
    location = location or ""
    excluded = _location_regex(tuple(patterns))
    if excluded is None or not (excluded.search(location.lower()) or _FOREIGN_CODE.search(location)):
        return False
    return not _US_HINT.search(location)


# ------------------------------------------------------------- ATS fetchers

def source_items(url, key=None, etag=None, track_etag=False, *, allow_bad_rows=False):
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


def _fetch_direct_board(ats, board, title_field, location_fields, url_fields):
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
            jobs.append({"id": f"{ats}:{board}:{row['id']}",
                         "title": board_text(row.get(title_field)),
                         "location": board_text(location), "url": link})
        except ValueError:
            SOURCE_HEALTH[url] = {**SOURCE_HEALTH.get(url, {}), "ok": False, "alert_only": True,
                                  "error": "Malformed board posting"}
    return jobs


def fetch_greenhouse(board: str):
    """Greenhouse public board API."""
    return _fetch_direct_board("greenhouse", board, "title", ("location", "name"), ("absolute_url",))


def fetch_lever(org: str):
    """Lever public postings API."""
    return _fetch_direct_board("lever", org, "text", ("categories", "location"), ("hostedUrl",))


def fetch_ashby(org: str):
    """Ashby public job-board API."""
    return _fetch_direct_board("ashby", org, "title", ("location",), ("jobUrl", "applyUrl"))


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


WORKDAY_PAGE_SIZE = 20
WORKDAY_MAX_PAGES = 2
WORKDAY_INTERVAL = 3600
MAX_RETRY_AFTER = 10  # cap a server-supplied Retry-After on ordinary fetches; keeps a mass 429 inside the 15-minute job timeout (24 threads)
WORKDAY_MAX_RETRY_AFTER = 6 * 3600  # cap a server-supplied Retry-After
WORKDAY_RESULTS_LOADER = None  # callable(boards) -> validated laptop results, set by pipeline.py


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
                  workday_facets=None, workday_searches=None, deadline=float("inf")):
    """Fetch up to max_pages per search and return the union of listings."""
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
                                       previous, deadline, quarantined)
        if result is None:
            failure = SOURCE_HEALTH[url]
            if failure.get("skipped") or time.monotonic() >= deadline:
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


def _fetch_workday_search(board, url, search_text, facets, max_pages, page_delay, previous, deadline, quarantined):
    tenant, site, host = board.split("/")
    jobs = []
    paths = set()
    total = None
    raw_postings = 0
    total_grew = False
    for page in range(max_pages):
        if time.monotonic() >= deadline:
            SOURCE_HEALTH[url] = {**previous, "ok": False, "error": "Workday board deadline exceeded"}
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
}


def _filter_digest(cfg, feed="simplify"):
    """Changes whenever a setting that affects which listings match changes,
    which invalidates the cached ETag."""
    keys = (feed, "include_keywords", "exclude_keywords", "title_exclude", "exclude_locations",
            "terms", "keep_unknown_terms")
    if feed == "boards":
        # Direct boards have no feed section; non-top boards also filter by channel roles.
        keys += ("alert_channels",)
    blob = json.dumps({k: cfg.get(k) for k in keys}, sort_keys=True)
    return hashlib.sha256(blob.encode()).hexdigest()[:16]


class FeedJobs(list):
    """Filtered jobs and, when complete, IDs present before filtering."""
    def __init__(self, jobs=(), present_ids=None, inactive_ids=None, title_excluded_ids=None, *, aged_jobs=()):
        super().__init__(jobs)
        self.present_ids = present_ids
        self.inactive_ids = inactive_ids or set()
        self.title_excluded_ids = title_excluded_ids or set()
        self.aged_jobs = aged_jobs


def title_excluded(title, cfg):
    return any(re.search(pattern, title or "", re.IGNORECASE)
               for pattern in cfg.get("title_exclude", []))


def listing_matches(job, cfg):
    title = job["title"]
    terms = cfg.get("terms", cfg.get("simplify", {}).get("terms", []))
    return (not title_excluded(title, cfg)
            and matches(title, cfg.get("include_keywords", ["intern"]), cfg.get("exclude_keywords", []))
            and not location_excluded(job.get("location", ""), cfg.get("exclude_locations", []))
            and term_matches(job, terms, cfg.get("keep_unknown_terms", True)))


def board_roles(cfg):
    return _keyword_regex(tuple(role for channel in cfg.get("alert_channels", []) for role in channel.get("roles", [])))


def _excluded_feed_ids(items, source, cfg):
    excluded, kept = set(), set()
    for item in items:
        if (not isinstance(item, dict) or item.get("active") is not True
                or type(item.get("id")) not in (str, int)):
            continue
        job_id = f"{source}:{item['id']}"
        (excluded if title_excluded(item.get("title"), cfg) else kept).add(job_id)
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
    label = item.get("category" if source == "simplify" else "season")
    if label is not None and (not isinstance(label, str) or INVALID_DB_TEXT.search(label)):
        return False
    for field in ("locations", "terms"):
        values = item.get(field, [])
        if not isinstance(values, list) or any(not isinstance(value, str) or INVALID_DB_TEXT.search(value)
                                                for value in values):
            return False
    date = item.get("date_posted")
    if date is not None and (type(date) not in (int, float) or not float("-inf") < date < float("inf")):
        return False
    try:
        urlparse(item.get("url", ""))
    except ValueError:
        return False
    return True


def fetch_simplify(cfg):
    """SimplifyJobs aggregated internship list (covers Workday/etc. companies)."""
    sim = cfg.get("simplify", {})
    url = sim.get("url", SIMPLIFY_URL)
    record = SOURCE_HEALTH.get(url, {})
    digest = _filter_digest(cfg)
    cached = (CONDITIONAL_FETCH and record.get("ok") and record.get("etag")
              and record.get("filter_digest") == digest
              and time.time() - record.get("full_fetch", 0) < FULL_FETCH_INTERVAL)
    data = source_items(url, etag=record["etag"] if cached else None, track_etag=CONDITIONAL_FETCH,
                        allow_bad_rows=True)
    if "raw_postings" in SOURCE_HEALTH.get(url, {}):
        SOURCE_HEALTH[url]["empty_grace_hours"] = 5
    if data is NOT_MODIFIED:
        # No raw snapshot was returned, so this run cannot close feed rows.
        return FeedJobs()
    data, present_ids, inactive_ids = _feed_status_snapshot(data, "simplify", url)
    if SOURCE_HEALTH.get(url, {}).get("ok") and SOURCE_HEALTH[url].get("etag"):
        SOURCE_HEALTH[url] = {**SOURCE_HEALTH[url], "filter_digest": digest, "full_fetch": time.time()}
    company_filter = [c.lower() for c in sim.get("company_keywords", [])]
    categories = {c.lower() for c in sim.get("include_categories", [])}
    category_roles = {name.lower(): _keyword_regex(tuple(words))
                      for name, words in sim.get("category_roles", {}).items() if words}
    category_exclude = {name.lower(): _keyword_regex(tuple(words))
                        for name, words in sim.get("category_exclude", {}).items() if words}
    min_age_days = sim.get("max_age_days", 14)
    cutoff = time.time() - min_age_days * 86400

    out, aged = [], []
    for j in data:
        if j["active"] is not True or j.get("is_visible", True) is not True:
            continue
        company = j.get("company_name", "")
        category = j.get("category") or ""
        by_company = not company_filter or company_matches(company, company_filter)
        by_category = category.lower() in categories
        if not (by_company or by_category):
            continue
        roles = category_roles.get(category.lower())
        if not by_company and roles and not roles.search(j.get("title", "").lower()):
            continue  # pulled for its category, but the role is not one you want
        blocked = category_exclude.get(category.lower())
        if not by_company and blocked and blocked.search(j.get("title", "").lower()):
            continue
        job = {
            "id": f"simplify:{j.get('id')}",
            "terms": j.get("terms", []),
            "company": company,
            "title": j.get("title", ""),
            "location": ", ".join(j.get("locations", [])[:3]),
            "url": j.get("url", ""),
            "category": category,
            "date_posted": j.get("date_posted"),
        }
        if not by_company:
            job["via_category"] = True  # wanted for its category, not a company you track
        (aged if isinstance(j.get("date_posted"), (int, float)) and j["date_posted"] < cutoff else out).append(job)
    return FeedJobs(out, present_ids, inactive_ids, _excluded_feed_ids(data, "simplify", cfg), aged_jobs=aged)


def vanshb03_terms(season, year):
    """The feed gives a bare season ("Fall"); label it like Simplify does so the
    season filter and the cross-source fingerprint treat both feeds alike."""
    names = [w.strip().title() for w in str(season or "").split("/") if w.strip()]
    return [f"{name} {year - 1 if name == 'Fall' else year}" for name in names]


def fetch_vanshb03(cfg):
    """vanshb03's internship list: same schema family as SimplifyJobs, but a
    different set of postings. Links are the maintainer's go.vansh.nyc shortlinks."""
    feed = cfg.get("vanshb03", {})
    cutoff = time.time() - feed.get("max_age_days", 7) * 86400
    year = feed.get("year", 2027)
    out, aged = [], []
    url = feed.get("url", VANSHB03_URL)
    items = source_items(url, allow_bad_rows=True)
    if "raw_postings" in SOURCE_HEALTH.get(url, {}):
        SOURCE_HEALTH[url]["empty_grace_hours"] = 5
    if items is NOT_MODIFIED:
        return FeedJobs()
    items, present_ids, inactive_ids = _feed_status_snapshot(items, "vanshb03", url)
    for j in items:
        if j["active"] is not True or j.get("is_visible", True) is not True:
            continue
        target = aged if isinstance(j.get("date_posted"), (int, float)) and j["date_posted"] < cutoff else out
        target.append({
            "id": f"vanshb03:{j.get('id')}",
            "terms": vanshb03_terms(j.get("season"), year),
            "company": j.get("company_name") or "",
            "title": j.get("title") or "",
            "location": ", ".join((j.get("locations") or [])[:3]),
            "url": j.get("url") or "",
            "date_posted": j.get("date_posted"),
        })
    return FeedJobs(out, present_ids, inactive_ids, _excluded_feed_ids(items, "vanshb03", cfg), aged_jobs=aged)


# Each upstream repository currently publishes its 100 most recent listings.
JOBRIGHT_MIN_ROWS_PER_REPO = 100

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
        for line in text.splitlines():
            m = JOBRIGHT_ROW.match(line)
            if not m:
                if "jobright.ai/jobs/info/" in line:
                    malformed = True
                continue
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
            (excluded_ids if title_excluded(m["title"], cfg) else kept_ids).add(job_id)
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
                }
            )
        if malformed or len(repo_ids) < JOBRIGHT_MIN_ROWS_PER_REPO or len(repo_ids) != parsed_rows:
            complete = False
            error = (f"Incomplete Jobright snapshot ({len(repo_ids)} distinct valid rows)"
                     if parsed_rows else "No parseable Jobright rows")
            SOURCE_HEALTH[url] = {**SOURCE_HEALTH.get(url, {}), "ok": False,
                                  "alert_only": True, "error": error}
    return FeedJobs(out, present_ids if complete else None, title_excluded_ids=excluded_ids - kept_ids, aged_jobs=aged)


# ------------------------------------------------------------ notifications

def notify_discord(webhook_url, jobs):
    """Individual messages in every batch; caller checkpoints each success."""
    posted, failed = [], set()
    for j in jobs:
        # Brackets/parens/spaces in untrusted text would break or rewrite the link.
        title = j["title"].replace("[", "(").replace("]", ")")
        link = j["url"].replace(")", "%29").replace("(", "%28").replace(" ", "%20")
        content = (f"**{j['company']}** — [{title}]({link})"
                   + (f" · {j['location']}" if j.get("location") else ""))
        # Avoid invalid payloads from unusually long feed fields.
        if len(content) > 2000:
            content = f"**{j['company'][:100]}** — {j['title'][:200]}\n{j['url']}"
        separator = "&" if "?" in webhook_url else "?"
        for attempt in range(3):
            try:
                r = requests.post(webhook_url + separator + "wait=true",
                                  json={"content": content, "allowed_mentions": {"parse": []}},
                                  timeout=TIMEOUT)
                if r.status_code == 200:
                    d = r.json()
                    posted.append({"mid": d["id"], "cid": d["channel_id"],
                                   "ts": time.time(), "job": j})
                    break
                if r.status_code != 429 and r.status_code < 500:
                    break
                if attempt < 2:
                    time.sleep(min(float(r.headers.get("Retry-After", 2 ** attempt)), 30))
            except (requests.RequestException, ValueError, KeyError):
                # Timeout can mean accepted-but-response-lost; keep pending.
                break
        if not posted or posted[-1]["job"]["id"] != j["id"]:
            failed.add(j["id"])
        time.sleep(0.4)
    return posted, failed


def notify_email(cfg, jobs):
    host = os.environ.get("SMTP_HOST", cfg.get("smtp_host", "smtp.gmail.com"))
    port = int(os.environ.get("SMTP_PORT", cfg.get("smtp_port", 587)))
    user = os.environ["SMTP_USER"]
    password = os.environ["SMTP_PASS"]
    to_addr = os.environ.get("ALERT_EMAIL", user)

    body_lines = []
    for j in jobs:
        body_lines.append(f"{j['company']} — {j['title']}")
        if j["location"]:
            body_lines.append(f"  {j['location']}")
        body_lines.append(f"  {j['url']}\n")
    msg = MIMEText("\n".join(body_lines))
    msg["Subject"] = f"[Internship Watcher] {len(jobs)} new posting(s)"
    msg["From"] = user
    msg["To"] = to_addr

    with smtplib.SMTP(host, port, timeout=30) as s:
        s.starttls(context=ssl.create_default_context())
        s.login(user, password)
        s.sendmail(user, [to_addr], msg.as_string())


# -------------------------------------------------------------------- main

class DiscoveredJobs(list):
    """Filtered jobs plus successful board snapshots, before filtering."""
    def __init__(self, jobs, boards, feeds=None, workday_checks=None, workday_checked_at=None,
                 feed_present_ids=None, feed_inactive_ids=None, feed_title_excluded_ids=None,
                 jobright_checks=None, *, aged_feed_jobs=()):
        super().__init__(jobs)
        self.boards = boards
        self.feeds = feeds or set()
        self.workday_checks = workday_checks or {}
        self.workday_checked_at = workday_checked_at
        self.feed_present_ids = feed_present_ids or {}
        self.feed_inactive_ids = feed_inactive_ids or {}
        self.feed_title_excluded_ids = feed_title_excluded_ids or {}
        self.jobright_checks = jobright_checks or {}
        self.aged_feed_jobs = aged_feed_jobs


def discover(cfg):
    jobs = []
    aged = []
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
            return c, fetcher(board)
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            SOURCE_HEALTH[board_url(c["ats"], company_board(c))] = {
                "ok": False, "error": type(exc).__name__}
            return c, []

    companies = cfg.get("companies", [])
    workday = [c for c in companies if c["ats"] == "workday"]
    others = [c for c in companies if c["ats"] != "workday"]
    # pipeline.py sets WORKDAY_RESULTS_LOADER to read laptop results from Supabase.
    use_laptop = WORKDAY_RESULTS_LOADER is not None
    jobright_enabled = cfg.get("jobright", {}).get("enabled", False)
    laptop = None
    laptop_checked_at = None
    if use_laptop and (workday or jobright_enabled):
        laptop_health_url = "workday:laptop-results"
        try:
            loaded = WORKDAY_RESULTS_LOADER([company_board(c) for c in workday])
            laptop_checked_at = parse_fetched_at(loaded["fetched_at"])
            laptop = loaded
            SOURCE_HEALTH[laptop_health_url] = {"ok": True, "last_success": time.time()}
        except Exception as exc:  # a missing table, stale row or DB error only skips Workday
            print(f"[warn] Laptop Workday results unavailable: {type(exc).__name__}")
            previous_laptop = SOURCE_HEALTH.get(laptop_health_url, {})
            unavailable_since = (getattr(exc, "unavailable_since", None)
                                 or previous_laptop.get("laptop_unavailable_since")
                                 or time.time())
            SOURCE_HEALTH[laptop_health_url] = {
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
                if raw_postings is not None:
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
    for company, found in other_results + [workday_jobs(c) for c in workday]:
        # Non-top boards are broad employers: keep only titles in a configured role.
        wanted = found if company.get("top", True) or roles is None else [
            j for j in found if roles.search((j.get("title") or "").lower())]
        jobs.extend({**j, "company": company["name"], "feed": "boards"} for j in wanted)
        key = company["ats"] + ":" + company_board(company)
        url = board_url(company["ats"], company_board(company))
        if SOURCE_HEALTH.get(url, {}).get("ok"):
            boards[key] = found
    if boards:
        feeds.add("boards")
    for name, fetcher in (("simplify", fetch_simplify), ("vanshb03", fetch_vanshb03),
                           ("jobright", fetch_jobright)):
        if cfg.get(name, {}).get("enabled", name == "simplify"):
            try:
                before = dict(SOURCE_HEALTH)
                found = fetcher(cfg)
                jobs.extend({**j, "agg": True, "feed": name} for j in found)
                aged.extend({**j, "agg": True, "feed": name} for j in getattr(found, "aged_jobs", ()))
                urls = ([cfg.get(name, {}).get("url", SIMPLIFY_URL if name == "simplify" else VANSHB03_URL)]
                        if name != "jobright" else
                        [f"https://raw.githubusercontent.com/jobright-ai/{repo}/master/README.md"
                         for repo in cfg.get(name, {}).get("repos", [])])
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
                SOURCE_HEALTH[name] = {"ok": False, "error": type(exc).__name__}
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
    return DiscoveredJobs(eligible(jobs), boards, feeds, workday_checks, laptop_checked_at,
                          feed_present_ids=feed_present_ids, feed_inactive_ids=feed_inactive_ids,
                          feed_title_excluded_ids=feed_title_excluded_ids,
                          jobright_checks=laptop.get("jobright_checks") if laptop and jobright_enabled else None,
                          aged_feed_jobs=list(eligible(aged)))


def seed_feed_changes(jobs, seen, ledger, cfg, last_scan, successful_feeds):
    """Seed newly matched historical jobs while retaining post-scan alerts."""
    filters = ledger.setdefault("feed_filters", {})
    # A fresh install (no completed scan yet) has no history to protect, so it delivers normally.
    changed = {job.get("feed") for job in jobs if job.get("feed")
               and filters.get(job["feed"]) != _filter_digest(cfg, job["feed"])
               } if isinstance(last_scan, (int, float)) else set()
    count = 0
    for job in jobs:
        posted = job.get("date_posted")
        if (job.get("feed") in changed and job["id"] not in seen
                and (not isinstance(posted, (int, float)) or not isinstance(last_scan, (int, float))
                     or posted <= last_scan)):
            seen.add(job["id"])
            count += 1
    for name in successful_feeds:
        filters[name] = _filter_digest(cfg, name)
    return count


def seeded_boards(ledger, seen, previous_sources, companies):
    """Migrate the frozen pre-feature configuration and any other known boards."""
    if "seeded_sources" in ledger:
        return set(ledger["seeded_sources"])
    seeded = set(load_json(LEGACY_BOARDS_PATH, []))
    for company in companies:
        key = company["ats"] + ":" + company_board(company)
        if (board_url(company["ats"], company_board(company)) in previous_sources
                or any(job_id.startswith(key + ":") for job_id in seen)):
            seeded.add(key)
    return seeded


def select_new(jobs, seen, ledger, now, ttl_days=DEFAULT_DEDUP_DAYS):
    """Exact identities persist; fuzzy cross-source fingerprints expire."""
    identities = ledger.setdefault("identities", {})
    recent_fingerprints = ledger.setdefault("fingerprints", {})
    cutoff = now - ttl_days * 86400
    recent_fingerprints = {key: timestamp for key, timestamp in recent_fingerprints.items()
                           if timestamp >= cutoff}
    ledger["fingerprints"] = recent_fingerprints
    new = []
    # Existing IDs seed current fingerprints without resurrecting old alerts.
    for j in jobs:
        if j["id"] in seen:
            identities[job_identity(j)] = j["id"]
            recent_fingerprints.setdefault(fingerprint(j), now)
    for j in jobs:
        identity, fp = job_identity(j), fingerprint(j)
        if j["id"] not in seen and identity not in identities:
            if not (j.get("agg") and fp in recent_fingerprints):
                new.append(j)
        seen.add(j["id"])
        identities[identity] = j["id"]
        recent_fingerprints.setdefault(fp, now)
    return new


def destinations(job, cfg):
    result = []
    companies = cfg.get("companies", [])
    top_names = {c["name"].lower() for c in companies if c.get("top", True)}
    # Boards marked "top": false are read directly for coverage but post to the main channel.
    non_top = {c["name"].lower() for c in companies if not c.get("top", True)}
    source = job["id"].split(":", 1)[0]
    top = ((source in ("greenhouse", "lever", "ashby", "simplify")
            and not job.get("via_category")
            and not (source != "simplify" and job["company"].lower() in non_top))
           or job["company"].lower() in top_names
           or company_matches(job["company"], cfg.get("simplify", {}).get("company_keywords", [])))
    hook = "DISCORD_WEBHOOK_URL_TOP" if top and os.environ.get("DISCORD_WEBHOOK_URL_TOP") else "DISCORD_WEBHOOK_URL"
    if os.environ.get(hook):
        result.append("discord:" + hook)
    if os.environ.get("SMTP_USER") and os.environ.get("SMTP_PASS"):
        result.append("email")
    # Personal profiles and shared alert channels route the same way.
    for preferences in [*cfg.get("profiles", {}).values(), *cfg.get("alert_channels", [])]:
        hook = preferences.get("webhook_env")
        if hook and os.environ.get(hook) and preference_matches(job, preferences):
            result.append("discord:" + hook)
    return list(dict.fromkeys(result))


def deliver(ledger, cfg, msg_map, checkpoint):
    # Bound work while retaining every undelivered job for the next run.
    budget = cfg.get("max_discord_per_run", DEFAULT_DISCORD_LIMIT)
    max_attempts = cfg.get("max_delivery_attempts", DEFAULT_MAX_DELIVERY_ATTEMPTS)
    dead = ledger.setdefault("dead", {})
    for entry in list(ledger.setdefault("pending", {}).values()):
        # Retire old tracker work without a retry or replaying completed alerts.
        if "notion" in entry["destinations"]:
            entry["destinations"] = [d for d in entry["destinations"] if d != "notion"]
            entry.get("tries", {}).pop("notion", None)
            if not entry.get("tries"):
                entry.pop("error", None)
        for destination in list(entry["destinations"]):
            job = entry["job"]
            success = False
            error = "DeliveryFailed"
            try:
                if destination.startswith("discord:"):
                    hook = os.environ.get(destination.split(":", 1)[1])
                    if not hook or budget <= 0:
                        continue
                    budget -= 1
                    records, failures = notify_discord(hook, [job])
                    success = not failures
                    for rec in records:
                        msg_map[rec["mid"]] = {k: rec[k] for k in ("cid", "ts", "job")}
                        save_json(MSG_MAP_PATH, msg_map)
                elif destination == "email":
                    notify_email(cfg, [job])
                    success = True
            except Exception as exc:
                # One malformed posting must never stop the jobs queued behind it.
                error = type(exc).__name__
            if success:
                entry["destinations"].remove(destination)
                entry.pop("error", None)
                entry.get("tries", {}).pop(destination, None)
                continue
            tries = entry.setdefault("tries", {})
            tries[destination] = tries.get(destination, 0) + 1
            entry["attempts"] = entry.get("attempts", 0) + 1
            entry["error"] = error
            if max_attempts and tries[destination] >= max_attempts:
                # Park it: reported in health.json but no longer retried or failing runs.
                dead[f"{job['id']}|{destination}"] = {
                    "job": job, "destination": destination, "error": error,
                    "attempts": tries[destination], "dead_at": time.time()}
                entry["destinations"].remove(destination)
                tries.pop(destination, None)
            checkpoint()
    ledger["pending"] = {k: v for k, v in ledger["pending"].items() if v["destinations"]}
    checkpoint()


def queue_deliveries(ledger, jobs, seen, cfg, now):
    """Record delivery intent before sending anything or acknowledging seen IDs."""
    pending = ledger.setdefault("pending", {})
    for job in jobs:
        targets = destinations(job, cfg)
        if targets:
            pending.setdefault(job["id"], {
                "job": job, "destinations": targets, "created": now,
            })
    ledger["known_ids"] = sorted(seen)


def github_api(method, path, payload=None):
    """Call the repo's GitHub API from Actions; returns JSON or None when unavailable."""
    token, repo = os.environ.get("GITHUB_TOKEN"), os.environ.get("GITHUB_REPOSITORY")
    if not (token and repo):
        return None
    try:
        r = requests.request(method, f"https://api.github.com/repos/{repo}/{path}", json=payload,
                             headers={**HEADERS, "Authorization": f"Bearer {token}",
                                      "Accept": "application/vnd.github+json"}, timeout=TIMEOUT)
    except requests.RequestException as exc:
        print(f"  [warn] GitHub {method} {path} -> {type(exc).__name__}")
        return None
    if not r.ok:
        print(f"  [warn] GitHub {method} {path} -> HTTP {r.status_code}")
        return None
    return r.json() if r.content else {}


def source_company(url, cfg):
    segments = set(urlparse(url).path.split("/"))
    return next((f"{c['name']} ({c.get('ats')}:{c['board']})" for c in cfg.get("companies", [])
                 if c.get("board") in segments), url)


def open_source_issue(url, source, cfg, now):
    """Open one issue for a source that stayed down; returns the issue number."""
    hours = (now - source["failing_since"]) / 3600
    last = source.get("last_success")
    last = datetime.fromtimestamp(last, timezone.utc).strftime("%Y-%m-%d %H:%M UTC") if last else "never"
    issue = github_api("POST", "issues", {
        "title": f"Source down: {source_company(url, cfg)}",
        "labels": [SOURCE_ISSUE_LABEL],
        "body": (f"The watcher has failed to read this source for {hours:.1f}h.\n\n"
                 f"- URL: {url}\n- Error: {source.get('error')}\n- Last success: {last}\n\n"
                 "Runs keep succeeding without it. This issue closes automatically "
                 "if the source recovers."),
    })
    return issue and issue.get("number")


def close_source_issue(number, reason="Source recovered; closing."):
    github_api("POST", f"issues/{number}/comments", {"body": reason})
    github_api("PATCH", f"issues/{number}", {"state": "closed", "state_reason": "completed"})


def track_source_issues(health, previous_sources, cfg):
    """Open an issue per stale source and close issues for recovered or removed sources."""
    now, sources = health["last_completed_scan"], health["sources"]
    for url, previous in previous_sources.items():
        if not previous.get("issue"):
            continue
        if url not in sources:
            # A board removed from config (or moved to a new slug) is no longer fetched.
            close_source_issue(previous["issue"], "Source no longer watched; closing.")
        elif sources[url].get("ok"):
            close_source_issue(previous["issue"])
    opened = []
    for url, source in sorted(sources.items()):
        if (not source.get("ok") and not source.get("skipped") and now - source["failing_since"] >= SOURCE_ALERT_AFTER
                and not source.get("issue") and (number := open_source_issue(url, source, cfg, now))):
            source["issue"] = number
            opened.append(number)
    if opened and os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as stream:
            stream.write(f"source_issues={' '.join(map(str, opened))}\n")


def report_health(health):
    save_json(ROOT / "health.json", health)
    summary = health_summary(health)
    print(summary)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as stream:
            stream.write(summary + "\n")
    return health_exit_code(health)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="Fetch and preview without writes or notifications")
    args = parser.parse_args(argv)
    cfg = load_json(CONFIG_PATH, {})
    validate_config(cfg)
    load_personal_webhooks()
    dry_run = args.dry_run or not notifications_enabled(cfg)
    global CONDITIONAL_FETCH
    CONDITIONAL_FETCH = not dry_run
    ledger_path = ROOT / "delivery_state.json"
    health_path = ROOT / "health.json"
    ledger = load_json(ledger_path, {})
    # Ledger IDs are authoritative after a crash between the two state writes.
    seen = set(load_json(SEEN_PATH, [])) | set(ledger.get("known_ids", []))
    previous_health = load_json(health_path, {})
    SOURCE_HEALTH.clear()
    SOURCE_HEALTH.update(previous_health.get("sources", {}))
    previous_sources = dict(SOURCE_HEALTH)
    sim_url = cfg.get("simplify", {}).get("url", SIMPLIFY_URL)
    if sim_url in SOURCE_HEALTH and ledger.get("feed_filters", {}).get("simplify") != _filter_digest(cfg):
        SOURCE_HEALTH[sim_url] = {**SOURCE_HEALTH.get(sim_url, {}), "filter_digest": None}
    seeded = seeded_boards(ledger, seen, previous_sources, cfg.get("companies", []))
    all_jobs = discover(cfg)
    for source, jobs in getattr(all_jobs, "boards", {}).items():
        if source not in seeded:
            seen.update(job["id"] for job in jobs)
            seeded.add(source)
    ledger["seeded_sources"] = sorted(seeded)
    quiet = seed_feed_changes(all_jobs, seen, ledger, cfg, previous_health.get("last_completed_scan"),
                              getattr(all_jobs, "feeds", set()))
    print(f"Quietly seeded {quiet} aggregate postings after filter changes.")
    # Fetchers replace a source record on every attempt. An unchanged object
    # belongs to a source no longer polled and must not stay in current health.
    current_sources = {url: record for url, record in SOURCE_HEALTH.items()
                       if record is not previous_sources.get(url)}
    now = time.time()
    new_jobs = select_new(all_jobs, seen, ledger, now, cfg.get("dedup_days", DEFAULT_DEDUP_DAYS))
    print(f"Found {len(all_jobs)} matching postings, {len(new_jobs)} new.")
    for j in new_jobs:
        print(f"  NEW: {j['company']} — {j['title']} ({j['url']})")
    if dry_run:
        print("Dry run: no state changes, notifications.")
        return 0

    queue_deliveries(ledger, new_jobs, seen, cfg, now)

    def checkpoint():
        save_json(ledger_path, ledger)

    checkpoint()  # persist intent before any external side effect
    save_json(SEEN_PATH, sorted(seen))
    msg_map = load_json(MSG_MAP_PATH, {})
    msg_map = {k: v for k, v in msg_map.items() if v["ts"] >= now - 3 * 86400}
    save_json(MSG_MAP_PATH, msg_map)
    sync_error = None
    try:
        deliver(ledger, cfg, msg_map, checkpoint)
    except Exception as exc:
        sync_error = type(exc).__name__
        print(f"[error] Sync failed: {sync_error}; checkpointed work will retry.")
    health = build_health(
        current_sources, previous_sources, now=now,
        matching_jobs=len(all_jobs), new_jobs=len(new_jobs),
        pending_deliveries=sum(len(entry["destinations"]) for entry in ledger["pending"].values()),
        dead_deliveries=len(ledger.get("dead", {})),
        sync_error=sync_error,
    )
    track_source_issues(health, previous_sources, cfg)
    exit_code = report_health(health)
    if exit_code == 0:
        jobs_path = ROOT / "jobs.json"
        current_export = build_jobs_export(
            all_jobs, load_json(jobs_path, []), cfg,
            now=now, retention_days=cfg.get("site_export_days", DEFAULT_SITE_EXPORT_DAYS),
        )
        save_json(jobs_path, current_export)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
