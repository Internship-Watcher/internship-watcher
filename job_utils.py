"""Shared job identity, cleaning, and season matching."""
import json
import re
from datetime import date, datetime, timezone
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
    if query.get('gh_jid'):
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
        return 'workday:' + host.split('.')[0] + ':' + parts[-1].lower()
    if not url:
        return 'id:' + job['id']
    # Sources list one page with and without "www." or an end slash.
    return 'url:' + urlunsplit((p.scheme, p.netloc.removeprefix('www.'), p.path.rstrip('/'), p.query, p.fragment))


UNKNOWN_TERMS = {'', 'n/a', 'na', 'none', 'unknown', 'tbd'}
_SEASON = r'(Fall|Winter|Spring|Summer|Autumn)'
_YEAR = r'(20[0-9]{2})'
TITLE_SEASON_PATTERN = rf'\b{_SEASON}\s*[-/]?\s*{_YEAR}\b|\b{_YEAR}\s*[-/]?\s*{_SEASON}\b'
SEASON_TERM_PATTERN = rf'^{_SEASON} {_YEAR}$'
_SEASON_WITH_YEAR = re.compile(TITLE_SEASON_PATTERN, re.I)
_SEASON_TERM = re.compile(SEASON_TERM_PATTERN, re.I)
SEASON_STARTS = {"winter": (1, 1), "spring": (1, 15), "summer": (6, 1), "fall": (9, 1)}


def season_start(term: str) -> date | None:
    if match := _SEASON_TERM.fullmatch(term):
        season, year = match.groups()
        return date(int(year), *SEASON_STARTS[season.lower().replace("autumn", "fall")])
    return None


def job_terms(job):
    explicit = [t for t in (job.get('terms') or []) if str(t).strip().lower() not in UNKNOWN_TERMS]
    inferred = _SEASON_WITH_YEAR.findall(job.get('title', ''))
    return sorted({s.lower().replace('autumn', 'fall') for s in explicit}
                  | {f'{(season or reverse_season).lower().replace("autumn", "fall")} {year or reverse_year}'
                     for season, year, reverse_year, reverse_season in inferred})


def term_matches(job, terms, keep_unknown=True, *, today: date | None = None) -> bool:
    today = today or datetime.now(timezone.utc).date()
    actual = job_terms(job)
    starts = [start for term in actual if (start := season_start(term)) is not None]
    if starts and max(starts) <= today:
        return False
    if not terms:
        return True
    wanted = {term.lower().replace("autumn", "fall") for term in terms
              if (season_start(term) or date.max) > today}
    if actual:
        return bool(set(actual) & wanted)
    years = set(re.findall(r"\b20\d{2}\b", job.get("title", "")))
    configured_years = {year for term in terms for year in re.findall(r"\b20\d{2}\b", term)}
    if years and configured_years and not any(year in years for term in wanted
                                               for year in re.findall(r"\b20\d{2}\b", term)):
        return False
    return keep_unknown
