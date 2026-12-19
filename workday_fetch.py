#!/usr/bin/env python3
"""Fetch Workday at home and write the results to Supabase (public.workday_results)."""
import argparse
import json
import os
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

import watcher
from job_feeds import board_url, company_board
from project_config import validate_config
from workday_results import (MAX_RESULTS_BYTES, MAX_DETAIL_CHECKS, detail_path,
                            read_check_candidates_db, validate_results, write_results_db)

LAPTOP_MAX_PAGES = 5
DEFAULT_WORKERS = 3
MAX_WORKERS = 4
BACKOFF_INITIAL = 30 * 60
BACKOFF_MAX = 6 * 3600
CHECK_PATH = watcher.ROOT / "laptop" / ".workday_checks.json"
DETAIL_DELAY = 1
BACKOFF_PATH = watcher.ROOT / "laptop" / ".workday_backoff.json"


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


def _fetch_board(company, blocked):
    """Fetch one board unless another worker already hit a Workday block."""
    board = company_board(company)
    if blocked.is_set():
        return board, {'ok': False, 'error': 'Skipped after Workday block', 'jobs': []}, {}
    url = board_url('workday', board)
    watcher.SOURCE_HEALTH.pop(url, None)
    try:
        jobs = watcher.fetch_workday(board, max_pages=company.get('max_pages', LAPTOP_MAX_PAGES),
                                     page_delay=1, workday_facets=company.get('workday_facets'))
    except (ValueError, TypeError, KeyError, AttributeError) as exc:
        return board, {'ok': False, 'error': type(exc).__name__, 'jobs': []}, {}
    record = dict(watcher.SOURCE_HEALTH.get(url, {}))
    ok = bool(record.get('ok'))
    if record.get('skipped'):
        blocked.set()
    return board, {'ok': ok, 'error': None if ok else str(record.get('error', 'Request failed')), 'jobs': jobs if ok else [], 'truncated': bool(record.get('truncated'))}, record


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
            retry = response.headers.get('Retry-After', '0')
            try:
                delay = float(retry)
            except (TypeError, ValueError):
                try:
                    delay = parsedate_to_datetime(retry).timestamp() - time.time()
                except (TypeError, ValueError, OverflowError):
                    delay = 0
            return 'unknown', time.time() + min(max(0, delay), BACKOFF_MAX)
        if 'application/json' not in content_type:
            return 'unknown', None
        body = response.json()
        if not isinstance(body, dict):
            return 'unknown', None
        if response.status_code == 200 and isinstance(body.get('jobPostingInfo'), dict) and body['jobPostingInfo'].get('id'):
            return 'live', None
        if ((response.status_code == 403 and body.get('errorCode') == 'S22')
                or (response.status_code == 404 and body.get('errorCode') == 'S21')):
            if body.get('httpStatus') == response.status_code:
                return 'removed', None
    except (watcher.requests.RequestException, ValueError):
        pass
    return 'unknown', None


def check_missing(boards, database_url, check_path, dry_run, blocked):
    capped = [board for board, result in boards.items() if result['ok'] and result['truncated']]
    if not capped or blocked.is_set():
        return 0
    try:
        cursor = json.loads(Path(check_path).read_text(encoding='utf-8'))['cursor']
        if not isinstance(cursor, str):
            raise ValueError('Invalid detail-check cursor')
    except FileNotFoundError:
        cursor = ''
    seen = {job['id'] for result in boards.values() for job in result['jobs']}
    candidates = read_check_candidates_db(database_url, capped, seen, cursor)
    retry_at = 0
    for board, job_id in candidates[:MAX_DETAIL_CHECKS]:
        if board not in capped or job_id in seen:
            continue
        time.sleep(DETAIL_DELAY)  # serial probes, including a gap after board fetching
        status, retry = probe_job(board, job_id)
        boards[board].setdefault('checks', {})[job_id] = status
        cursor = job_id
        if retry is not None:
            blocked.set()
            retry_at = retry
            break
    if candidates and not dry_run:
        atomic_write(check_path, {'cursor': cursor})
    counts = {status: sum(value == status for result in boards.values()
                          for value in result.get('checks', {}).values())
              for status in ('removed', 'live', 'unknown')}
    print('Workday detail checks: ' + ', '.join(f'{count} {status}' for status, count in counts.items()))
    return retry_at


def collect(config, *, backoff_path=BACKOFF_PATH, dry_run=False, workers=DEFAULT_WORKERS,
            database_url=None, check_path=CHECK_PATH):
    """Fetch every Workday board. Different companies run on up to `workers`
    threads (each board still pages sequentially with a 1s gap); use 1 to keep
    the laptop quiet, for example while gaming."""
    companies = [c for c in config['companies'] if c['ats'] == 'workday']
    state = load_backoff(backoff_path)
    if time.time() < state['retry_at']:
        print(f"Workday backoff active until {datetime.fromtimestamp(state['retry_at'], timezone.utc).isoformat()}")
        return None
    fetched_at = datetime.now(timezone.utc).isoformat()
    blocked = threading.Event()
    results = {}
    with ThreadPoolExecutor(max_workers=max(1, min(workers, MAX_WORKERS))) as pool:
        futures = []
        for index, company in enumerate(companies):
            futures.append(pool.submit(_fetch_board, company, blocked))
            if index < len(companies) - 1:
                time.sleep(1)  # stagger starts so requests never burst
        for future in futures:
            board, result, record = future.result()
            results[board] = (result, record)
    boards = {company_board(c): results[company_board(c)][0] for c in companies}
    detail_retry = check_missing(boards, database_url, check_path, dry_run, blocked) if database_url else 0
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
    data = collect(config, dry_run=args.dry_run, workers=args.workers,
                   database_url=os.environ['WORKDAY_DATABASE_URL'] if args.db else None)
    if data is None:
        return 0
    if args.dry_run:
        print(json.dumps(data, indent=2))
    else:
        if args.out:
            atomic_write(args.out, data)
        if args.db:
            write_results_db(os.environ['WORKDAY_DATABASE_URL'], data)
            print('Wrote Workday results to Supabase')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
