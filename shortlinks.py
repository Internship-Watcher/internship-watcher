"""Resolve only Vansh shortlinks; never request the external posting itself.

Successful IDs are immutable cache entries. Failed attempts back off for a day;
rate limits pause the whole resolver. The caller persists the cache.
"""
import re
import time
from datetime import timezone
from email.utils import parsedate_to_datetime
from urllib.parse import urljoin, urlsplit

import requests
from requests.structures import CaseInsensitiveDict

import net_safety
from job_utils import canonical_url

MAX_REQUESTS = 40
MAX_SECONDS = 60
REQUEST_INTERVAL = 0.5
TIMEOUT = (3, 5)
FAILURE_BACKOFF = 86400
MAX_HOPS = 3
HEADERS = {'User-Agent': 'internship-watcher/1.0 (shortlink identity resolver)'}
SHORTLINK = re.compile(r'https?://go\.vansh\.nyc/([A-Za-z0-9_-]+)(?:\?[^\s#]*)?(?:#[^\s]*)?', re.I)
REDIRECTS = {301, 302, 303, 307, 308}


def shortlink_id(url):
    match = SHORTLINK.fullmatch(url or '')
    return match.group(1) if match else None


def _target_url(url):
    if not isinstance(url, str) or len(url) > 8192 or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in url):
        return None
    try:
        p = urlsplit(url)
        if p.username or p.password or p.port not in (None, 80, 443):
            return None
        if not net_safety.is_public_url(url):
            return None
        return canonical_url(url)
    except ValueError:
        return None


def _retry_delay(value, now):
    try:
        seconds = float(value)
    except (ValueError, TypeError):
        try:
            date = parsedate_to_datetime(value)
            seconds = date.replace(tzinfo=date.tzinfo or timezone.utc).timestamp() - now
        except (ValueError, TypeError, OverflowError):
            seconds = 3600
    return min(FAILURE_BACKOFF, max(3600, seconds))


def cached_target(key, links, load_hop=None):
    """Follow stored redirects without requesting any URLs."""
    visited = set()
    for _ in range(MAX_HOPS):
        if key in visited:
            break
        visited.add(key)
        if load_hop is not None and key not in links:
            load_hop(key)
        target = links.get(key, {}).get('url')
        if not target:
            break
        key = shortlink_id(target)
        if key is None:
            return target
    return None


def resolve_jobs(jobs, cache, *, load_hop=None):
    """Replace URLs in-place, retaining IDs and discovery/closure metadata.

    At most 40 HEAD/GET requests, paced at <=2/s, starting within 60 seconds
    (a final request may take its timeout). GET only reads response headers.
    Follow at most three short-domain hops, stopping at the first public target.
    Unresolved jobs keep their shortlink and the existing view's fuzzy fallback.
    """
    links = cache.setdefault('links', {})
    started = time.monotonic()
    last_request = None
    requests_left = MAX_REQUESTS

    def request(method, url):
        nonlocal requests_left, last_request
        if requests_left <= 0 or time.monotonic() - started >= MAX_SECONDS:
            return None
        if last_request is not None:
            time.sleep(max(0, REQUEST_INTERVAL - (time.monotonic() - last_request)))
        if time.monotonic() - started >= MAX_SECONDS:
            return None
        requests_left -= 1
        last_request = time.monotonic()
        fetch = requests.head if method == 'HEAD' else requests.get
        response = fetch(url, headers=HEADERS, timeout=TIMEOUT,
                         allow_redirects=False, stream=True)
        try:
            return response.status_code, CaseInsensitiveDict(response.headers)
        finally:
            response.close()

    for job in jobs:
        if not job.get('id', '').startswith('vanshb03:'):
            continue
        key = shortlink_id(job.get('url'))
        if not key:
            continue
        target = cached_target(key, links, load_hop)
        if target:
            job['url'] = target
            continue
        entry = links.get(key, {})
        now = time.time()
        if (now < max(entry.get('retry_at', 0), cache.get('retry_at', 0))
                or requests_left <= 0 or time.monotonic() - started >= MAX_SECONDS):
            continue
        url = 'https://go.vansh.nyc/' + key
        target = None
        attempted = False
        deferred = False
        visited = set()
        for _ in range(MAX_HOPS):
            if url in visited:
                break
            visited.add(url)
            hop_key = shortlink_id(url)
            if load_hop is not None and hop_key not in links:
                load_hop(hop_key)
            hop = links.get(hop_key, {})
            if hop.get('url'):
                destination = hop['url']
                next_key = shortlink_id(destination)
                if next_key:
                    url = 'https://go.vansh.nyc/' + next_key
                    continue
                target = destination
                break
            if now < max(hop.get('retry_at', 0), cache.get('retry_at', 0)):
                break
            try:
                result = request('HEAD', url)
                if result is None:
                    deferred = True
                    break
                attempted = True
                status, headers = result
                # Some shorteners implement redirects only for GET. Stream and
                # close immediately: never download HTML or follow an ATS hop.
                if status in (200, 405, 501):
                    result = request('GET', url)
                    if result is None:
                        deferred = True
                        break
                    status, headers = result
                if status == 429:
                    cache['retry_at'] = now + _retry_delay(headers.get('Retry-After'), now)
                    break
                if status not in REDIRECTS or not headers.get('Location'):
                    break
                location = headers['Location']
                if len(location) > 8192 or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in location):
                    break
                destination = urljoin(url, location)
                next_key = shortlink_id(destination)
                if next_key:
                    url = 'https://go.vansh.nyc/' + next_key
                    continue
                # An unrecognized short-domain path is not a posting URL.
                if (urlsplit(destination).hostname or '').lower() == 'go.vansh.nyc':
                    break
                target = _target_url(destination)
                break
            except (requests.RequestException, ValueError):
                attempted = True
                break
        if target:
            for hop_url in visited:
                links[shortlink_id(hop_url)] = {'url': target}
            job['url'] = target
        elif attempted and not deferred:
            links[key] = {'retry_at': now + FAILURE_BACKOFF}
