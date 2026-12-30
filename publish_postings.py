"""Publish a complete, newly generated website snapshot. No network requests to boards here."""
import json
import time
from pathlib import Path

from psycopg.types.json import Jsonb

import db
from posting_signals import clean_signals, lock_signals


def read_snapshot(folder, now_ms):
    def read(name):
        path = folder / f'.{name}.json'
        if path.stat().st_size > 5_000_000:
            raise ValueError('Oversize snapshot')
        data = json.loads(path.read_text(encoding='utf-8'))
        timestamp = data['updated']
        if type(timestamp) is not int or not 0 <= now_ms - timestamp < 3600_000:
            raise ValueError('Expected files from this refresh')
        return data

    posting = read('posting-index')
    if (set(posting) - {'started'} != {'updated', 'jobs', 'checked', 'total', 'failed'}
            or not isinstance(posting['jobs'], dict)
            or not 0 < posting['checked'] <= posting['total']):
        raise ValueError('Incomplete posting index')
    for signals in posting['jobs'].values():
        if (not isinstance(signals, dict) or set(signals) - {'pay', 'sponsorship'}
                or not isinstance(signals.get('pay', ''), str) or len(signals.get('pay', '')) > 65
                or signals.get('sponsorship') not in (None, 'welcome', 'mentioned')):
            raise ValueError('Invalid listing signals')
    payload = {'posting': posting}
    for source in ('simplify', 'vanshb03'):
        status = read(f'{source}-status')
        if set(status) != {'updated', 'closed', 'offers'}:
            raise ValueError('Invalid status fields')
        for field in ('closed', 'offers'):
            ids = status[field]
            if not isinstance(ids, list) or not all(isinstance(i, str) and i.startswith(source + ':') for i in ids):
                raise ValueError('Wrong source in status file')
        payload[source] = status
    return payload


def read_coverage(folder: Path, posting: dict) -> tuple[int, list[str]]:
    path = folder / '.posting-index.json.coverage'
    if path.stat().st_size > 5_000_000:
        raise ValueError('Oversize posting coverage')
    data = json.loads(path.read_text(encoding='utf-8'))
    started, ids = data['started'], data['checked']
    if (data['updated'] != posting['updated'] or type(started) is not int
            or not 0 < started <= posting['updated'] or started != posting.get('started', started)
            or not isinstance(ids, list) or not all(isinstance(job, str) for job in ids)
            or len(set(ids)) != len(ids) or len(ids) != posting['checked']):
        raise ValueError('Coverage must match the posting scan')
    return started, ids


def publish(conn, payload, *, started: int | None = None, checked_ids: list[str] | None = None):
    with conn.transaction():
        if started is not None:
            lock_signals(conn)
        result = conn.execute('''
            insert into public.posting_snapshot (id, generated_ms, payload) values (true, %s, %s)
            on conflict (id) do update set generated_ms = excluded.generated_ms, payload = excluded.payload
            where public.posting_snapshot.generated_ms < excluded.generated_ms
        ''', (payload['posting']['updated'], Jsonb(payload)))
        if result.rowcount != 1:
            raise ValueError('Existing snapshot is newer or identical')
        if started is not None:
            clean_signals(conn, started, checked_ids or [])


if __name__ == '__main__':
    folder = Path(__file__).parent / 'site'
    snapshot = read_snapshot(folder, time.time_ns() // 1_000_000)
    started, checked_ids = read_coverage(folder, snapshot['posting'])
    with db.connect() as connection:
        publish(connection, snapshot, started=started, checked_ids=checked_ids)
    print('Published public posting snapshot:', snapshot['posting']['checked'], 'roles checked')
