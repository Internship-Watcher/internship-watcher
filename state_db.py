"""Read and write private pipeline value documents in the existing state store."""
import json
import os
from collections.abc import Callable

import psycopg
from psycopg.types.json import Jsonb

from compressed_json import compress_json, decompress_json

MAX_SHORTLINK_BYTES = 16 * 1024 * 1024
WORKDAY_PROCESSED = "workday_processed"


def _connect():
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError("DATABASE_URL is not set")
    return psycopg.connect(url, prepare_threshold=None, connect_timeout=20)


def load_health():
    """Fetch the single health value document, or an empty initial state."""
    with _connect() as conn:
        row = conn.execute(
            "select value from public.state_docs where name = 'health.json' and kind = 'value'"
        ).fetchone()
    return row[0] if row else {}


def save_health(value, *, confirm: Callable[[], bool] | None = None) -> bool:
    """Replace the single health value document in one transaction."""
    with _connect() as conn:
        def store(document):
            conn.execute(
                """insert into public.state_docs (name, kind, value)
                   values ('health.json', 'value', %s)
                   on conflict (name) do update set kind = 'value', value = excluded.value,
                       updated_at = now()""",
                (Jsonb(document),),
            )

        store(value)
        if confirm is not None and not confirm():
            # Keep health for alerts, but commit the marker only after delivery succeeds.
            store({key: item for key, item in value.items() if key != WORKDAY_PROCESSED})
            return False
    return True


def forget_workday_processed(marker):
    """Clear the marker used by a failed run without replacing other health fields."""
    with _connect() as conn:
        conn.execute(
            """update public.state_docs set value = value - 'workday_processed', updated_at = now()
               where name = 'health.json' and kind = 'value' and value->'workday_processed' = %s""",
            (Jsonb(marker),),
        )


def load_shortlinks():
    """Private, durable ID-to-target cache; no new table or runtime file."""
    with _connect() as conn:
        row = conn.execute(
            "select value from public.state_docs where name = 'vansh_shortlinks' and kind = 'value'"
        ).fetchone()
    return decompress_json(row[0], MAX_SHORTLINK_BYTES) if row else {}


def save_shortlinks(value):
    raw = json.dumps(value, separators=(',', ':')).encode('ascii')
    # Keep accepting large legacy caches while bounding every compressed read.
    stored = compress_json(raw) if len(raw) <= MAX_SHORTLINK_BYTES else value
    with _connect() as conn:
        conn.execute(
            """insert into public.state_docs (name, kind, value)
               values ('vansh_shortlinks', 'value', %s)
               on conflict (name) do update set kind = 'value', value = excluded.value,
                   updated_at = now()""",
            (Jsonb(stored),),
        )
