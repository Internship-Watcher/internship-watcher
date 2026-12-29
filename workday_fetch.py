#!/usr/bin/env python3
"""Fetch Workday at home and write the results to Supabase (public.workday_results)."""
import argparse
import json
import os
import re
import sys
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor, wait
import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

import watcher
from job_feeds import board_url, company_board
from project_config import validate_config
from workday_results import (CLOCK_SKEW, JOBRIGHT_ID, MAX_DETAIL_CHECKS, MAX_FIELD_CHARS,
                             MAX_JOBRIGHT_CHECKS, MAX_RESULTS_BYTES, RESULTS_MAX_AGE,
                             detail_path, parse_fetched_at, read_check_candidates_db,
                             read_jobright_check_candidates_db, valid_job, validate_results,
                             write_results_db)

LAPTOP_MAX_PAGES = 5
DEFAULT_WORKERS = 3
MAX_WORKERS = 4
BACKOFF_INITIAL = 30 * 60
BACKOFF_MAX = 6 * 3600
CHECK_PATH = watcher.ROOT / "laptop" / ".workday_checks.json"
JOBRIGHT_CHECK_PATH = watcher.ROOT / "laptop" / ".jobright_checks.json"
DETAIL_DELAY = 1
BOARD_BUDGET = 12 * 60
BACKOFF_PATH = watcher.ROOT / "laptop" / ".workday_backoff.json"
JOBRIGHT_DETAIL = re.compile(
    r'<script\s+id="jobright-helper-job-detail-info"\s+type="application/json"[^>]*>(.*?)</script>',
    re.DOTALL,
)
CHALLENGE_PAGE = re.compile(r'<title>\s*(?:Just a moment|Access Denied)|/cdn-cgi/challenge-platform', re.I)


def load_backoff(path):
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {'blocks': 0, 'retry_at': 0}
    if (not isinstance(data, dict) or type(data.get('blocks')) is not int
            or data['blocks'] < 0 or type(data.get('retry_at')) not in (int, float)
            or not 0 <= data['retry_at'] < 1e12):
        raise ValueError('Invalid laptop backoff state; inspect the state file')
    return data


def warn_bad_check_state(path, source):
    print(f'[warn] Could not read valid {Path(path).name} state. Skipping {source} detail checks.',
          file=sys.stderr)


def load_jobright_state(path):
    try:
        state = load_backoff(path)
        checked = state.get('checked', [])
        if not isinstance(checked, list) or any(
            not isinstance(job_id, str) or not JOBRIGHT_ID.fullmatch(job_id) for job_id in checked
        ):
            raise ValueError('Invalid Jobright check history')
        return state
    except (OSError, ValueError, RecursionError):
        warn_bad_check_state(path, 'Jobright')
        return None


def load_workday_state(path):
    try:
        state = json.loads(Path(path).read_text(encoding='utf-8'))
        cursor = state.get('cursor') if isinstance(state, dict) else None
        if not isinstance(cursor, str) or '\0' in cursor:
            raise ValueError('Invalid detail-check cursor')
        cursor.encode('utf-8')  # a lone surrogate would fail later, in the database query
        if cursor:
            # The cursor is a database sort key, including for skipped candidates.
            ats, board, path = cursor.split(':', 2)
            if ats != 'workday' or len(board.split('/')) != 3 or not path.startswith('/job/'):
                raise ValueError('Invalid detail-check cursor')
        return state
    except FileNotFoundError:
        return {'cursor': ''}
    except (OSError, ValueError, RecursionError):
        warn_bad_check_state(path, 'Workday')
        return None


def retry_after(response):
    retry = response.headers.get('Retry-After', '0')
    try:
        delay = float(retry)
    except (TypeError, ValueError):
        try:
            delay = parsedate_to_datetime(retry).timestamp() - time.time()
        except (TypeError, ValueError, OverflowError):
            delay = 0
    return time.time() + min(max(0, delay), BACKOFF_MAX)


def _fetch_board(company, blocked, deadline):
    """Fetch one board unless another worker already hit a Workday block."""
    board = company_board(company)
    if blocked.is_set():
        return board, {'ok': False, 'error': 'Skipped after Workday block', 'jobs': []}, {}
    if time.monotonic() >= deadline:
        return board, {'ok': False, 'error': 'Workday board deadline exceeded', 'jobs': []}, {}
    url = board_url('workday', board)
    watcher.SOURCE_HEALTH.pop(url, None)
    try:
        jobs = watcher.fetch_workday(board, max_pages=company.get('max_pages', LAPTOP_MAX_PAGES),
                                     page_delay=1, workday_facets=company.get('workday_facets'),
                                     workday_searches=company.get('workday_searches'), deadline=deadline)
    except (ValueError, TypeError, KeyError, AttributeError) as exc:
        return board, {'ok': False, 'error': type(exc).__name__, 'jobs': []}, {}
    record = dict(watcher.SOURCE_HEALTH.get(url, {}))
    if record.get('skipped'):
        blocked.set()
    elif time.monotonic() >= deadline:
        return board, {'ok': False, 'error': 'Workday board deadline exceeded', 'jobs': []}, {}
    ok = bool(record.get('ok'))
    result = {'ok': ok, 'error': None if ok else str(record.get('error', 'Request failed')),
              'jobs': [], 'truncated': bool(record.get('truncated'))}
    if ok:
        for job in jobs:
            job['title'] = job['title'][:MAX_FIELD_CHARS]
            try:
                usable = valid_job(job, board)
            except ValueError:
                usable = False
            if usable:
                result['jobs'].append(job)
            else:
                record.setdefault('quarantined_ids', set()).add(job['id'])
                result['truncated'] = True
        if record.get('quarantined_ids'):
            print(f'Workday skipped {len(record["quarantined_ids"])} invalid listings: {board}')
    # Distinguish an empty search from raw results the parser could not use.
    if ok and not jobs and 'raw_postings' in record:
        result['total'] = record['raw_postings']
    return board, result, record


def log_unknown(board, status, body=None):
    """Say why a check was inconclusive; print only a well-formed code from the reply."""
    code = body.get('errorCode') if isinstance(body, dict) else None
    if not isinstance(code, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,20}', code):
        code = 'no-code'
    print(f'Workday detail check unknown: {board}: HTTP {status} {code}')


def probe_job(board, job_id):
    """Return (live/removed/unknown, block retry time or None), without retries.

    A generic 403/404 (e.g. a proxy challenge) is NOT proof of removal. Require
    Workday's JSON error code as well as its status. Never follow redirects.
    """
    tenant, site, host = board.split('/')
    path = detail_path(board, job_id)
    url = f'https://{tenant}.{host}.myworkdayjobs.com/wday/cxs/{tenant}/{site}{path}'
    try:
        response = watcher.requests.get(url, headers=watcher.HEADERS,
                                        timeout=10, allow_redirects=False)
        content_type = response.headers.get('Content-Type', '').lower()
        if response.status_code == 429 or 'html' in content_type:
            log_unknown(board, response.status_code)
            return 'unknown', retry_after(response)
        if 'application/json' not in content_type:
            log_unknown(board, response.status_code)
            return 'unknown', None
        body = response.json()
        if not isinstance(body, dict):
            log_unknown(board, response.status_code)
            return 'unknown', None
        if response.status_code == 200 and isinstance(body.get('jobPostingInfo'), dict) and body['jobPostingInfo'].get('id'):
            return 'live', None
        if ((response.status_code == 403 and body.get('errorCode') == 'S22')
                or (response.status_code == 404 and body.get('errorCode') in ('S21', 'HTTP_404'))):
            if type(body.get('httpStatus')) is int and body['httpStatus'] == response.status_code:
                return 'removed', None
        log_unknown(board, response.status_code, body)
    except (watcher.requests.RequestException, ValueError) as exc:
        print(f'Workday detail check unknown: {board}: {type(exc).__name__}')
    return 'unknown', None


def probe_jobright(job_id):
    """Use the embedded boolean for the requested job on the canonical page."""
    if not JOBRIGHT_ID.fullmatch(job_id):
        return 'unknown', None
    public_id = job_id.split(':', 1)[1]
    try:
        response = watcher.requests.get(f'https://jobright.ai/jobs/info/{public_id}',
                                        headers=watcher.HEADERS, timeout=10, allow_redirects=False)
        if (response.status_code in (403, 429) or response.headers.get('cf-mitigated') == 'challenge'
                or CHALLENGE_PAGE.search(response.text)):
            return 'unknown', max(time.time() + BACKOFF_INITIAL, retry_after(response))
        if response.status_code == 200 and (match := JOBRIGHT_DETAIL.search(response.text)):
            body = json.loads(match[1])
            job = body.get('jobResult') if isinstance(body, dict) else None
            if isinstance(job, dict) and job.get('jobId') == public_id and type(job.get('isDeleted')) is bool:
                return ('removed' if job['isDeleted'] else 'live'), None
    except (watcher.requests.RequestException, ValueError):
        pass
    return 'unknown', None


def check_jobright(database_url, state, *, deadline=float('inf')):
    if time.monotonic() >= deadline or time.time() < state['retry_at']:
        return {}
    checked = state.setdefault('checked', [])
    candidates = read_jobright_check_candidates_db(database_url, checked)
    if candidates == [] and checked:
        checked.clear()  # the next pass can revisit live or inconclusive jobs
        candidates = read_jobright_check_candidates_db(database_url, checked)
    if candidates is None:
        return {}
    checks = {}
    for job_id in candidates:
        if time.monotonic() >= deadline:
            break
        time.sleep(DETAIL_DELAY)
        if time.monotonic() >= deadline:
            break
        status, retry = probe_jobright(job_id)
        checks[job_id] = status
        if retry is not None:
            state['retry_at'] = retry
            print('Jobright detail checks paused after a challenge or rate limit')
            break
        checked.append(job_id)
    return checks


def check_missing(boards, database_url, state, blocked, *, deadline=float('inf'), quarantined=()):
    capped = [board for board, result in boards.items()
              if result['ok'] and result['truncated'] and board not in quarantined]
    if state is None or not capped or blocked.is_set() or time.monotonic() >= deadline:
        return 0
    cursor = state['cursor']
    seen = {job['id'] for result in boards.values() for job in result['jobs']}
    from psycopg import Error  # only the database path needs it

    try:
        candidates = read_check_candidates_db(database_url, capped, seen, cursor)
    except Error as exc:
        print(f'Workday detail checks unknown: {type(exc).__name__}')
        return 0
    retry_at = 0
    for board, job_id in candidates[:MAX_DETAIL_CHECKS]:
        if board not in capped or job_id in seen:
            continue
        if time.monotonic() >= deadline:
            break
        try:
            detail_path(board, job_id)
        except ValueError as exc:
            print(f'[warn] Skipping invalid Workday detail candidate for {board}: {exc}', file=sys.stderr)
            cursor = job_id
            continue
        time.sleep(DETAIL_DELAY)  # serial probes, including a gap after board fetching
        if time.monotonic() >= deadline:
            break
        status, retry = probe_job(board, job_id)
        boards[board].setdefault('checks', {})[job_id] = status
        cursor = job_id
        if retry is not None:
            blocked.set()
            retry_at = retry
            break
    state['cursor'] = cursor
    counts = {status: sum(value == status for result in boards.values()
                          for value in result.get('checks', {}).values())
              for status in ('removed', 'live', 'unknown')}
    print('Workday detail checks: ' + ', '.join(f'{count} {status}' for status, count in counts.items()))
    return retry_at


def recent_checks(state, fresh, now, fetched_at, limit, valid_id, seen=()):
    """Keep original scan times locally, while sending only schema-1 status strings."""
    previous = state.get('recent_checks')
    checks = {}
    if isinstance(previous, dict):
        for job_id, entry in previous.items():
            if (isinstance(entry, list) and len(entry) == 2 and type(entry[0]) in (int, float)
                    and now - RESULTS_MAX_AGE < entry[0] <= now + CLOCK_SKEW
                    and entry[1] in ('removed', 'live', 'unknown') and valid_id(job_id)):
                checks[job_id] = entry
    checks.update({job_id: [fetched_at, status] for job_id, status in fresh.items()})
    for job_id in seen:
        checks.pop(job_id, None)
    # This scan's checks always go out; replays only fill the space left, removals first.
    # Otherwise already-used removals could crowd out the "still live" checks that keep jobs visible.
    ordered = sorted(checks, key=lambda job_id: (job_id not in fresh, checks[job_id][1] != 'removed',
                                                 -checks[job_id][0]))
    if checks or 'recent_checks' in state:
        state['recent_checks'] = {job_id: checks[job_id] for job_id in ordered[:20 * limit]}
    return {job_id: checks[job_id][1] for job_id in ordered}


def retain_checks(data, workday_state, jobright_state, quarantined):
    fetched_at = parse_fetched_at(data['fetched_at']).timestamp()
    now = datetime.now(timezone.utc).timestamp()
    boards = data['boards']
    payload = {**data, 'boards': {board: dict(result) for board, result in boards.items()}}
    if workday_state is not None:
        def workday_id(job_id):
            parts = job_id.split(':', 2)
            if len(parts) != 3 or parts[1] not in boards:
                return False
            try:
                detail_path(parts[1], job_id)
            except ValueError:
                return False
            return True

        seen = {job['id'] for result in boards.values() for job in result['jobs']}
        seen.update(job_id for ids in quarantined.values() for job_id in ids)
        fresh = {job_id: status for result in boards.values()
                 for job_id, status in result.get('checks', {}).items()}
        checks = recent_checks(workday_state, fresh, now, fetched_at, MAX_DETAIL_CHECKS, workday_id, seen)
        outgoing = {}
        for job_id, status in checks.items():
            board = job_id.split(':', 2)[1]
            if boards[board]['ok'] and boards[board]['truncated'] and board not in quarantined:
                outgoing[job_id] = status
                if len(outgoing) == MAX_DETAIL_CHECKS:
                    break
        for result in payload['boards'].values():
            result.pop('checks', None)
        for job_id, status in outgoing.items():
            board = job_id.split(':', 2)[1]
            payload['boards'][board].setdefault('checks', {})[job_id] = status
    if jobright_state is not None:
        checks = recent_checks(jobright_state, data.get('jobright_checks', {}), now, fetched_at,
                               MAX_JOBRIGHT_CHECKS, JOBRIGHT_ID.fullmatch)
        if checks:
            payload['jobright_checks'] = dict(list(checks.items())[:MAX_JOBRIGHT_CHECKS])
    # Replay is optional. A batch near the size limit still gets its fresh results out.
    if len(json.dumps(payload)) > MAX_RESULTS_BYTES:
        return data
    return payload


def collect(config, *, backoff_path=BACKOFF_PATH, dry_run=False, workers=DEFAULT_WORKERS,
            database_url=None, check_path=None, jobright_state=None, published_workday_state=None):
    """Fetch every Workday board. Different companies run on up to `workers`
    threads (each board still pages sequentially with a 1s gap); use 1 to keep
    the laptop quiet, for example while gaming."""
    started = time.monotonic()
    board_deadline = started + BOARD_BUDGET
    detail_deadline = started + 14 * 60  # Windows stops the task after 20 minutes
    companies = [c for c in config['companies'] if c['ats'] == 'workday']
    state = load_backoff(backoff_path)
    if time.time() < state['retry_at']:
        print(f"Workday backoff active until {datetime.fromtimestamp(state['retry_at'], timezone.utc).isoformat()}")
        return None
    fetched_at = datetime.now(timezone.utc).isoformat()
    blocked = threading.Event()
    results = {}
    pool = ThreadPoolExecutor(max_workers=max(1, min(workers, MAX_WORKERS)))
    try:
        futures = []
        for index, company in enumerate(companies):
            if time.monotonic() >= board_deadline:
                break
            futures.append(pool.submit(_fetch_board, company, blocked, board_deadline))
            if index < len(companies) - 1:
                time.sleep(1)  # stagger starts so requests never burst
        finished, _ = wait(futures, timeout=max(0, board_deadline - time.monotonic()))
        for future in finished:
            board, result, record = future.result()
            results[board] = (result, record)
    finally:
        # A slow request must not hold up publishing. Workers check the deadline
        # before every new page, and requests already in flight have their own timeout.
        pool.shutdown(wait=False, cancel_futures=True)
    boards = {}
    for company in companies:
        board = company_board(company)
        result, _ = results.get(board, ({'ok': False, 'error': 'Workday board deadline exceeded', 'jobs': []}, {}))
        boards[board] = result
        if not result['ok']:
            print(f'Workday board failed: {board}: {result["error"]}')
    quarantined = {board: record['quarantined_ids'] for board, (_, record) in results.items()
                   if record.get('quarantined_ids')}
    detail_retry = 0
    workday_state = None
    previous_workday_state = None
    if database_url:
        workday_state = load_workday_state(check_path or CHECK_PATH)
        if workday_state is not None:
            previous_workday_state = dict(workday_state)
        detail_retry = check_missing(boards, database_url, workday_state, blocked,
                                     deadline=detail_deadline, quarantined=quarantined)
    if blocked.is_set():
        retry_after = max((record.get('retry_at', 0) for _, record in results.values()), default=0)
        blocks = state['blocks'] + 1
        cooldown = min(BACKOFF_MAX, BACKOFF_INITIAL * 2 ** min(blocks - 1, 4))
        retry_at = max(time.time() + cooldown, retry_after, detail_retry)
        if not dry_run:
            atomic_write(backoff_path, {'blocks': blocks, 'retry_at': retry_at})
        print(f"Workday block: cooling down until {datetime.fromtimestamp(retry_at, timezone.utc).isoformat()}")
    elif all(result['ok'] for result in boards.values()) and state['blocks'] and not dry_run:
        atomic_write(backoff_path, {'blocks': 0, 'retry_at': 0})
    data = {'schema': 1, 'fetched_at': fetched_at, 'boards': boards}
    if database_url and jobright_state is not None and config.get('jobright', {}).get('enabled'):
        checks = check_jobright(database_url, jobright_state, deadline=detail_deadline)
        if checks:
            data['jobright_checks'] = checks
    if database_url and not dry_run and published_workday_state is not None:
        data = retain_checks(data, workday_state, jobright_state, quarantined)
    if published_workday_state is not None and workday_state != previous_workday_state:
        published_workday_state.update(workday_state)
    validate_results(data, [company_board(c) for c in companies])
    return data


def atomic_write(path, data):
    raw = (json.dumps(data, indent=2, ensure_ascii=False) + '\n').encode('utf-8')
    if len(raw) > MAX_RESULTS_BYTES:
        raise ValueError('Results too large')
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    name = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            name = stream.name
            stream.write(raw)
        os.replace(name, path)
    finally:
        if name and os.path.exists(name):
            os.unlink(name)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, help='also write a local results file (debugging)')
    parser.add_argument('--dry-run', action='store_true', help='fetch and print without writing anything')
    parser.add_argument('--db', action='store_true',
                        help='write to Supabase public.workday_results using WORKDAY_DATABASE_URL (restricted role)')
    parser.add_argument('--workers', type=int, default=DEFAULT_WORKERS, choices=range(1, MAX_WORKERS + 1),
                        help='companies fetched in parallel (1 = quiet mode)')
    args = parser.parse_args(argv)
    if not args.out and not args.dry_run and not args.db:
        parser.error('specify --db, --out, or --dry-run')
    if args.db and not os.environ.get('WORKDAY_DATABASE_URL'):
        parser.error('--db needs the WORKDAY_DATABASE_URL environment variable')
    config = json.loads(watcher.CONFIG_PATH.read_text(encoding='utf-8'))
    validate_config(config)
    jobright_state = None
    previous_jobright_state = None
    if args.db and config.get('jobright', {}).get('enabled'):
        jobright_state = load_jobright_state(JOBRIGHT_CHECK_PATH)
        if jobright_state is not None:
            previous_jobright_state = dict(jobright_state)
            if 'checked' in jobright_state:
                previous_jobright_state['checked'] = jobright_state['checked'].copy()
    workday_state = {}
    data = collect(config, dry_run=args.dry_run, workers=args.workers,
                   database_url=os.environ['WORKDAY_DATABASE_URL'] if args.db else None,
                   jobright_state=jobright_state, published_workday_state=workday_state)
    if data is None:
        return 0
    if args.dry_run:
        print(json.dumps(data, indent=2))
    else:
        if args.out:
            atomic_write(args.out, data)
        if args.db:
            write_results_db(os.environ['WORKDAY_DATABASE_URL'], data)
            pending_jobright = jobright_state if jobright_state != previous_jobright_state else None
            for path, state in ((CHECK_PATH, workday_state), (JOBRIGHT_CHECK_PATH, pending_jobright)):
                if state:
                    try:
                        atomic_write(path, state)
                    except (OSError, ValueError) as exc:
                        print(f'[warn] Could not save {path.name} after publishing: {type(exc).__name__}',
                              file=sys.stderr)
            print('Wrote Workday results to Supabase')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
