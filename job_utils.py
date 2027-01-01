"""Shared job identity, cleaning, and season matching."""
import json
import re
from collections.abc import Mapping
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit


def load_json(path, default):
    path = Path(path)
    if not path.exists():
        return default
    # A corrupt file must stop the run, never look like a missing one.
    return json.loads(path.read_text())


_CONTROL_CHARS = re.compile(r'[\x00-\x1f\x7f]+')


def clean_text(value):
    """A feed field as a single-line string; null and control characters become blank."""
    return '' if value is None else _CONTROL_CHARS.sub(' ', str(value)).strip()


def posted_at(job: Mapping) -> datetime | None:
    value = job.get("posted_at")
    if value is None:
        value = job.get("date_posted", job.get("posted_date"))
    try:
        if isinstance(value, datetime):
            stamp = value
        elif type(value) in (int, float):
            return datetime.fromtimestamp(value, tz=timezone.utc)
        elif isinstance(value, str):
            stamp = datetime.fromisoformat(value)
        else:
            return None
        return stamp if stamp.tzinfo is not None else stamp.replace(tzinfo=timezone.utc)
    except (ValueError, OSError, OverflowError):
        return None


def clean_job(job):
    """Normalize untrusted feed fields so one odd posting cannot crash a run
    or store an unusable value. Non-http(s) URLs are blanked."""
    cleaned = dict(job)
    for field in ('company', 'title', 'location', 'url'):
        cleaned[field] = clean_text(job.get(field))
    if urlsplit(cleaned['url']).scheme.lower() not in ('http', 'https'):
        cleaned['url'] = ''
    cleaned['title'] = cleaned['title'] or 'Untitled'
    return cleaned


_SMARTRECRUITERS_POSTING_PATH = re.compile(r'/([^/]+)/([0-9]+)(?:-[^/]+)?/*')


def _smartrecruiters_posting(host, path):
    if host == 'smartrecruiters.com' or (host or '').endswith('.smartrecruiters.com'):
        return _SMARTRECRUITERS_POSTING_PATH.fullmatch(path)
    return None


def canonical_url(url):
    """Remove known campaign tags, preserving job IDs and SPA fragments."""
    p = urlsplit(url or '')
    query = [(k, v) for k, v in parse_qsl(p.query, keep_blank_values=True)
             if not k.lower().startswith('utm_')
             and k.lower() not in {'gh_src', 'lever-source', 'lever-origin',
                                   'fbclid', 'gclid', 'mc_cid', 'mc_eid'}]
    # SmartRecruiters public links optionally append the job title to the ID.
    posting = _smartrecruiters_posting(p.hostname, p.path)
    path = f'/{posting[1]}/{posting[2]}' if posting else p.path
    return urlunsplit((p.scheme.lower(), p.netloc.lower(), path,
                       urlencode(sorted(query)), p.fragment))


def job_identity(job):
    url = canonical_url(job.get('url', ''))
    p = urlsplit(url)
    host = p.hostname or ''
    parts = [s for s in p.path.split('/') if s]
    query = dict(parse_qsl(p.query))
    # A decoded %00 can't be stored; such a link is identified by its URL below.
    if query.get('gh_jid') and not _CONTROL_CHARS.search(query['gh_jid']):
        return 'greenhouse:' + query['gh_jid']
    if host == 'greenhouse.io' or host.endswith('.greenhouse.io'):
        if 'jobs' in parts and parts.index('jobs') + 1 < len(parts):
            return 'greenhouse:' + parts[parts.index('jobs') + 1]
    for domain, ats in (('lever.co', 'lever'), ('ashbyhq.com', 'ashby')):
        if host == domain or host.endswith('.' + domain):
            if len(parts) >= 2:
                return ats + ':' + parts[0].lower() + ':' + parts[1]
    posting = _smartrecruiters_posting(host, p.path)
    if posting:
        return f'smartrecruiters:{posting[1].lower()}:{posting[2]}'
    # Workday links differ by locale prefix, site and location segment; the job slug
    # (title plus requisition ID) is stable, so feeds and the board share one identity.
    if host.endswith('.myworkdayjobs.com') and 'job' in parts and parts[-1] != 'job':
        # An application link is the job's link with a step after it ("/apply/applyManually").
        if 'apply' in parts[parts.index('job') + 2:]:
            parts = parts[:parts.index('apply', parts.index('job') + 2)]
        return 'workday:' + host.split('.')[0] + ':' + parts[-1].lower()
    if not url:
        return 'id:' + job['id']
    # Sources list one page with and without "www." or an end slash.
    return 'url:' + urlunsplit((p.scheme, p.netloc.removeprefix('www.'), p.path.rstrip('/'), p.query, p.fragment))


UNKNOWN_TERMS = {'', 'n/a', 'na', 'none', 'unknown', 'tbd'}
_SEASON = r'(Fall|Winter|Spring|Summer|Autumn)'
_YEAR = r'(20\d{2})'
_SEASON_WITH_YEAR = re.compile(
    rf'\b{_SEASON}\s*[-/]?\s*{_YEAR}\b|\b{_YEAR}\s*[-/]?\s*{_SEASON}\b', re.I)


def job_terms(job):
    explicit = [t for t in (job.get('terms') or []) if str(t).strip().lower() not in UNKNOWN_TERMS]
    inferred = _SEASON_WITH_YEAR.findall(job.get('title', ''))
    return sorted({s.lower().replace('autumn', 'fall') for s in explicit}
                  | {f'{(season or reverse_season).lower().replace("autumn", "fall")} {year or reverse_year}'
                     for season, year, reverse_year, reverse_season in inferred})


def term_matches(job, terms, keep_unknown=True):
    actual = job_terms(job)
    if not terms:
        return True
    if actual:
        return bool(set(actual) & {t.lower() for t in terms})
    years = set(re.findall(r"\b20\d{2}\b", job.get("title", "")))
    wanted_years = {year for term in terms for year in re.findall(r"\b20\d{2}\b", term)}
    if years and wanted_years and not years & wanted_years:
        return False
    return keep_unknown
