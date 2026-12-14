"""Publish a complete, newly generated website snapshot. No network requests to boards here."""
import json
import time
from pathlib import Path

from psycopg.types.json import Jsonb

import db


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
    if (set(posting) != {'updated', 'jobs', 'checked', 'total', 'failed'}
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


def publish(conn, payload):
    result = conn.execute('''
        insert into public.posting_snapshot (id, generated_ms, payload) values (true, %s, %s)
        on conflict (id) do update set generated_ms = excluded.generated_ms, payload = excluded.payload
        where public.posting_snapshot.generated_ms < excluded.generated_ms
    ''', (payload['posting']['updated'], Jsonb(payload)))
    if result.rowcount != 1:
        raise ValueError('Existing snapshot is newer or identical')


if __name__ == '__main__':
    snapshot = read_snapshot(Path(__file__).parent / 'site', time.time_ns() // 1_000_000)
    with db.connect() as connection:
        publish(connection, snapshot)
    print('Published public posting snapshot:', snapshot['posting']['checked'], 'roles checked')
