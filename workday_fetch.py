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
from typing import Any
from urllib.parse import urlsplit

import watcher
from job_feeds import INVALID_DB_TEXT, board_url, company_board
from project_config import validate_config, workday_link_checks_enabled
from workday_results import (JOBRIGHT_ID, MAX_DETAIL_CHECKS, MAX_FIELD_CHARS, MAX_LINK_CHECKS,
                             MAX_RESULTS_BYTES,
                             detail_path, read_check_candidates_db,
                             read_jobright_check_candidates_db, read_link_check_candidates_db,
                             valid_job, valid_link_check_id, validate_results,
                             workday_link_target, write_results_db)

LAPTOP_MAX_PAGES = 5
DEFAULT_WORKERS = 3
MAX_WORKERS = 4
BACKOFF_INITIAL = 30 * 60
BACKOFF_MAX = 6 * 3600
CHECK_PATH = watcher.ROOT / "laptop" / ".workday_checks.json"
JOBRIGHT_CHECK_PATH = watcher.ROOT / "laptop" / ".jobright_checks.json"
LINK_CHECK_PATH = watcher.ROOT / "laptop" / ".workday_link_checks.json"
DETAIL_DELAY = 1
# Jobright began showing its security check at 40 pages a run, one second apart.
JOBRIGHT_BATCH = 20
JOBRIGHT_DELAY = 3
MAX_PENDING_REMOVALS = 200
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


def load_jobright_state(path) -> dict[str, Any] | None:
    try:
        state = load_backoff(path)
        checked = state.get('checked', [])
        removed = state.get('removed', [])
        for ids in (checked, removed):
            if not isinstance(ids, list) or any(
                not isinstance(job_id, str) or not JOBRIGHT_ID.fullmatch(job_id) for job_id in ids
            ):
                raise ValueError('Invalid Jobright check history')
        if isinstance(removed, list) and len(removed) > MAX_PENDING_REMOVALS:
            raise ValueError('Invalid Jobright removal history')
        return {key: state[key] for key in ('blocks', 'retry_at', 'checked', 'removed') if key in state}
    except (OSError, ValueError, RecursionError):
        warn_bad_check_state(path, 'Jobright')
        return None


def load_workday_state(path) -> dict[str, Any] | None:
    try:
        state = json.loads(Path(path).read_text(encoding='utf-8'))
        cursor = state.get('cursor') if isinstance(state, dict) else None
        if not isinstance(cursor, str) or INVALID_DB_TEXT.search(cursor):
            raise ValueError('Invalid detail-check cursor')
        if cursor:
            # The cursor is a database sort key, including for skipped candidates.
            ats, board, path = cursor.split(':', 2)
            if ats != 'workday' or len(board.split('/')) != 3 or not path.startswith('/job/'):
                raise ValueError('Invalid detail-check cursor')
        removed = state.get('removed', [])
        if not isinstance(removed, list) or len(removed) > MAX_PENDING_REMOVALS:
            raise ValueError('Invalid Workday removal history')
        for job_id in removed:
            if not isinstance(job_id, str) or INVALID_DB_TEXT.search(job_id):
                raise ValueError('Invalid Workday removal history')
            _, board, _ = job_id.split(':', 2)
            detail_path(board, job_id)
        return {key: state[key] for key in ('cursor', 'removed') if key in state}
    except FileNotFoundError:
        return {'cursor': ''}
    except (OSError, ValueError, RecursionError):
        warn_bad_check_state(path, 'Workday')
        return None


def load_link_state(path) -> dict[str, Any] | None:
    try:
        state = json.loads(Path(path).read_text(encoding='utf-8'))
        cursor = state.get('cursor') if isinstance(state, dict) else None
        if (not isinstance(cursor, str) or INVALID_DB_TEXT.search(cursor)
                or cursor and not cursor.startswith('vanshb03:')):
            raise ValueError('Invalid Workday link cursor')
        removed = state.get('removed', [])
        if (not isinstance(removed, list) or len(removed) > MAX_PENDING_REMOVALS
                or any(not valid_link_check_id(job_id) for job_id in removed)):
            raise ValueError('Invalid Workday link removal history')
        return {'cursor': cursor, 'removed': removed}
    except FileNotFoundError:
        return {'cursor': ''}
    except (OSError, ValueError, RecursionError):
        warn_bad_check_state(path, 'Workday link')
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
                                     workday_searches=company.get('workday_searches'), deadline=deadline,
                                     stop=blocked.is_set)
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
        blocked = (response.status_code in (403, 429) or response.headers.get('cf-mitigated') == 'challenge'
                   or CHALLENGE_PAGE.search(response.text) is not None)
        if not blocked and response.status_code == 303:
            redirect = urlsplit(response.headers.get('Location', ''))
            blocked = redirect.netloc.lower() in ('', 'jobright.ai') and redirect.path == '/_jr/security/challenge'
        if blocked:
            return 'unknown', max(time.time() + BACKOFF_INITIAL, retry_after(response))
        if response.status_code == 200 and (match := JOBRIGHT_DETAIL.search(response.text)):
            body = json.loads(match[1])
            job = body.get('jobResult') if isinstance(body, dict) else None
            if isinstance(job, dict) and job.get('jobId') == public_id and type(job.get('isDeleted')) is bool:
                return ('removed' if job['isDeleted'] else 'live'), None
    except (watcher.requests.RequestException, ValueError):
        pass
    return 'unknown', None


def probe_batch(candidates, removed, limit):
    pending = dict.fromkeys(removed)
    eligible = set(candidates)
    rotation = [job_id for job_id in candidates if job_id not in pending]
    retry_slots = max(limit // 2, limit - len(rotation))
    retries = [job_id for job_id in pending if job_id in eligible][:retry_slots]
    return retries + rotation[:limit - len(retries)]


def update_removals(pending, checks):
    # Unchecked IDs keep their place. Newly confirmed removals join the tail.
    removed = [job_id for job_id in dict.fromkeys(pending) if job_id not in checks]
    removed.extend(job_id for job_id, status in checks.items() if status == 'removed')
    return removed[-MAX_PENDING_REMOVALS:]


def check_jobright(database_url, state, *, deadline=float('inf'), save_pause=None):
    """`save_pause` stores a pause at once: the rest of the state waits until the results are published."""
    before = {**state, 'checked': list(state.get('checked', []))}
    if time.monotonic() >= deadline or time.time() < state['retry_at']:
        return {}
    checked = state.setdefault('checked', [])
    removed = state.get('removed', [])
    candidates = (read_jobright_check_candidates_db(database_url, checked, removed) if removed
                  else read_jobright_check_candidates_db(database_url, checked))
    if candidates == [] and checked:
        checked.clear()  # the next pass can revisit live or inconclusive jobs
        candidates = read_jobright_check_candidates_db(database_url, checked)
    if candidates is None:
        return {}
    priority = set(removed).intersection(candidates)
    if candidates and len(priority) == len(candidates):
        # Finish this pass with the pending retries. The next run starts a new pass.
        checked.clear()
    checks = {}
    blocked = False
    batch = probe_batch(candidates, removed, JOBRIGHT_BATCH)
    for job_id in batch:
        if time.monotonic() >= deadline:
            break
        time.sleep(JOBRIGHT_DELAY)
        if time.monotonic() >= deadline:
            break
        status, retry = probe_jobright(job_id)
        checks[job_id] = status
        if retry is not None:
            blocked = True
            state['blocks'] = state.get('blocks', 0) + 1
            cooldown = min(BACKOFF_MAX, BACKOFF_INITIAL * 2 ** min(state['blocks'] - 1, 4))
            state['retry_at'] = max(retry, time.time() + cooldown)
            if save_pause:
                save_pause({**before, 'blocks': state['blocks'], 'retry_at': state['retry_at']})
            print('Jobright detail checks paused after a challenge or rate limit')
            break
        if status != 'removed':
            checked.append(job_id)
    if checks and len(checks) == len(batch) and not blocked:
        state['blocks'] = 0
    if removed or any(status == 'removed' for status in checks.values()):
        state['removed'] = update_removals((job_id for job_id in removed if job_id in priority), checks)
    return checks


def check_missing(boards, database_url, state, blocked, *, deadline=float('inf'), quarantined=()):
    capped = [board for board, result in boards.items()
              if result['ok'] and result['truncated'] and board not in quarantined]
    if state is None or not capped or blocked.is_set() or time.monotonic() >= deadline:
        return 0
    cursor = state['cursor']
    removed = state.get('removed', [])
    priority = set(removed)
    seen = {job['id'] for result in boards.values() for job in result['jobs']}
    from psycopg import Error  # only the database path needs it

    try:
        candidates = read_check_candidates_db(database_url, capped, seen, cursor, removed)
    except Error as exc:
        print(f'Workday detail checks unknown: {type(exc).__name__}')
        return 0
    retry_at = 0
    candidate_boards = {job_id: board for board, job_id in candidates}
    if removed:
        state['removed'] = [job_id for job_id in removed
                            if job_id in candidate_boards or job_id.split(':', 2)[1] not in capped]
    for job_id in probe_batch(candidate_boards, removed, MAX_DETAIL_CHECKS):
        board = candidate_boards[job_id]
        if board not in capped or job_id in seen:
            continue
        if time.monotonic() >= deadline:
            break
        try:
            detail_path(board, job_id)
        except ValueError as exc:
            print(f'[warn] Skipping invalid Workday detail candidate for {board}: {exc}', file=sys.stderr)
            if job_id not in priority:
                cursor = job_id
            continue
        time.sleep(DETAIL_DELAY)  # serial probes, including a gap after board fetching
        if time.monotonic() >= deadline:
            break
        status, retry = probe_job(board, job_id)
        boards[board].setdefault('checks', {})[job_id] = status
        if job_id not in priority:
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


def check_links(database_url, state, blocked, *, deadline):
    if blocked.is_set() or time.monotonic() >= deadline:
        return {}, 0
    from psycopg import Error

    removed = state.get('removed', [])
    try:
        candidates = dict(read_link_check_candidates_db(database_url, state['cursor'], removed))
    except Error as exc:
        print(f'Workday link checks unknown: {type(exc).__name__}')
        return {}, 0
    priority = set(removed).intersection(candidates)
    checks = {}
    retry_at = 0
    for job_id in probe_batch(candidates, removed, MAX_LINK_CHECKS):
        if blocked.is_set() or time.monotonic() >= deadline:
            break
        url = candidates[job_id]
        target = workday_link_target(url) if valid_link_check_id(job_id) else None
        retry = None
        if target is not None:
            time.sleep(DETAIL_DELAY)
            if blocked.is_set() or time.monotonic() >= deadline:
                break
            status, retry = probe_job(*target)
            checks[job_id] = {'url': url, 'status': status}
        if job_id not in priority:
            state['cursor'] = job_id
        if target is None:
            priority.discard(job_id)
        if retry is not None:
            blocked.set()
            retry_at = retry
            break
    statuses = {job_id: check['status'] for job_id, check in checks.items()}
    if removed or 'removed' in statuses.values():
        state['removed'] = update_removals((job_id for job_id in removed if job_id in priority), statuses)
    return checks, retry_at


def save_workday_block(path, blocks, retry, *, dry_run):
    cooldown = min(BACKOFF_MAX, BACKOFF_INITIAL * 2 ** min(blocks - 1, 4))
    retry_at = max(time.time() + cooldown, retry)
    if not dry_run:
        atomic_write(path, {'blocks': blocks, 'retry_at': retry_at})
    print(f"Workday block: cooling down until {datetime.fromtimestamp(retry_at, timezone.utc).isoformat()}")


def collect(config, *, backoff_path=BACKOFF_PATH, dry_run=False, workers=DEFAULT_WORKERS,
            database_url=None, check_path=None, jobright_state=None, published_workday_state=None, link_state=None,
            save_jobright_pause=None):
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
    earlier_block = blocked.is_set()
    board_retry = max((record.get('retry_at', 0) for _, record in results.values()), default=0)
    if earlier_block:
        save_workday_block(backoff_path, state['blocks'] + 1, max(board_retry, detail_retry), dry_run=dry_run)
    data = {'schema': 1, 'fetched_at': fetched_at, 'boards': boards}
    if database_url and jobright_state is not None and config.get('jobright', {}).get('enabled'):
        checks = check_jobright(database_url, jobright_state, deadline=detail_deadline, save_pause=save_jobright_pause)
        if checks:
            data['jobright_checks'] = checks
    link_retry = 0
    if not earlier_block and database_url and link_state is not None and workday_link_checks_enabled(config):
        checks, link_retry = check_links(database_url, link_state, blocked, deadline=detail_deadline)
        if checks:
            data['link_checks'] = checks
    if blocked.is_set():
        if not earlier_block:
            save_workday_block(backoff_path, state['blocks'] + 1, max(board_retry, link_retry), dry_run=dry_run)
    elif all(result['ok'] for result in boards.values()) and state['blocks'] and not dry_run:
        atomic_write(backoff_path, {'blocks': 0, 'retry_at': 0})
    if workday_state is not None:
        checks = {job_id: status for result in boards.values()
                  for job_id, status in result.get('checks', {}).items()}
        pending = [job_id for job_id in workday_state.get('removed', [])
                   if job_id.split(':', 2)[1] in boards]
        seen = {job['id'] for result in boards.values() for job in result['jobs']}
        removed = update_removals((job_id for job_id in pending if job_id not in seen), checks)
        if removed or 'removed' in workday_state:
            workday_state['removed'] = removed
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
    link_state = load_link_state(LINK_CHECK_PATH) if args.db and workday_link_checks_enabled(config) else None
    previous_link_state = dict(link_state) if link_state is not None else None
    workday_state = {}
    data = collect(config, dry_run=args.dry_run, workers=args.workers,
                   database_url=os.environ['WORKDAY_DATABASE_URL'] if args.db else None,
                   jobright_state=jobright_state, published_workday_state=workday_state, link_state=link_state,
                   save_jobright_pause=lambda state: atomic_write(JOBRIGHT_CHECK_PATH, state))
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
            pending_links = link_state if link_state != previous_link_state else None
            for path, state in ((CHECK_PATH, workday_state), (JOBRIGHT_CHECK_PATH, pending_jobright),
                                (LINK_CHECK_PATH, pending_links)):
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
