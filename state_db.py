"""Read and write private pipeline value documents in the existing state store."""
import json
import os
import sys
from collections.abc import Callable
from typing import TypedDict, cast

import psycopg
from psycopg.types.json import Jsonb

from compressed_json import compress_json, decompress_json

MAX_SHORTLINK_BYTES = 16 * 1024 * 1024
MAX_HEALTH_SOURCE_BYTES = 1024 * 1024
WORKDAY_PROCESSED = "workday_processed"
_COMPRESSED_HEALTH_SOURCES = "sources_zlib"
_HEALTH_NUMBER_FIELDS = frozenset({
    "failing_since", "last_attempt", "retry_at", "laptop_unavailable_since",
    "unavailable_since", "empty_since", "raw_scan_at", "empty_grace_hours",
})
_SHORTLINK_PARTS = "vansh_shortlinks_by_key"
_RETRY_KEY = ":retry_at"
_IMPORT_KEY = ":legacy_changed"


class ShortlinkEntry(TypedDict, total=False):
    url: str
    retry_at: float


class ShortlinkState(TypedDict, total=False):
    links: dict[str, ShortlinkEntry]
    retry_at: float


def _connect():
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError("DATABASE_URL is not set")
    return psycopg.connect(url, prepare_threshold=None, connect_timeout=20)


def _decode_health_sources(envelope):
    payload = envelope.get("zlib_b64") if isinstance(envelope, dict) else None
    # Allow room for base64 and zlib framing before allocating decoded bytes.
    if (not isinstance(payload, str) or len(payload) > 2 * MAX_HEALTH_SOURCE_BYTES
            or envelope.keys() != {"zlib_b64"}):
        raise ValueError("Invalid or oversized source health envelope")
    sources = decompress_json(envelope, MAX_HEALTH_SOURCE_BYTES)
    if not isinstance(sources, dict):
        raise ValueError("Invalid source health map")
    return sources


def _valid_health_source(record):
    if not isinstance(record, dict):
        return False
    size = record.get("raw_snapshot_size", 0)
    if type(size) is not int or size < 0:
        return False
    limit = sys.float_info.max
    # Range comparison also rejects oversized integers without converting them to floats.
    for key in _HEALTH_NUMBER_FIELDS & record.keys():
        number = record[key]
        if type(number) not in (int, float) or not -limit <= number <= limit:
            return False
    return True


def load_health():
    """Fetch the health document and discard malformed source records."""
    with _connect() as conn:
        row = conn.execute(
            "select value from public.state_docs where name = 'health.json' and kind = 'value'"
        ).fetchone()
    if not row or not isinstance(row[0], dict):
        return {}
    value = dict(row[0])
    sources = value.pop("sources", None)
    if _COMPRESSED_HEALTH_SOURCES in value:
        try:
            sources = _decode_health_sources(value.pop(_COMPRESSED_HEALTH_SOURCES))
        except ValueError as exc:
            print(f"Source health cache ignored: {exc}", file=sys.stderr)
    if isinstance(sources, dict):
        valid = {key: record for key, record in sources.items() if _valid_health_source(record)}
        if valid or not sources:
            value["sources"] = valid
    return value


def save_health(value, *, confirm: Callable[[], bool] | None = None) -> bool:
    """Replace the single health value document in one transaction."""
    document = value
    if "sources" in value:
        raw = json.dumps(value["sources"], separators=(",", ":")).encode("ascii")
        if len(raw) <= MAX_HEALTH_SOURCE_BYTES:
            document = dict(value)
            del document["sources"]
            document[_COMPRESSED_HEALTH_SOURCES] = compress_json(raw)
    with _connect() as conn:
        def store(stored):
            conn.execute(
                """insert into public.state_docs (name, kind, value)
                   values ('health.json', 'value', %s)
                   on conflict (name) do update set kind = 'value', value = excluded.value,
                       updated_at = now()""",
                (Jsonb(stored),),
            )

        store(document)
        if confirm is not None and not confirm():
            # Keep health for alerts, but commit the marker only after delivery succeeds.
            store({key: item for key, item in document.items() if key != WORKDAY_PROCESSED})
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


def load_shortlinks() -> ShortlinkState:
    """Read the legacy cache format."""
    with _connect() as conn:
        row = conn.execute(
            "select value from public.state_docs where name = 'vansh_shortlinks' and kind = 'value'"
        ).fetchone()
    return cast(ShortlinkState, decompress_json(row[0], MAX_SHORTLINK_BYTES)) if row else {}


def save_shortlinks(value: ShortlinkState) -> None:
    """Write the legacy format, retained for compatibility."""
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


# Compare only the legacy tuple version on normal reads. Its compressed value
# stays available to an older pipeline, and its next write invalidates the marker.
_LEGACY_VERSION = "(legacy.xmin::text || ':' || extract(epoch from legacy.updated_at)::text)"
_LEGACY_CHANGED = f"""
     from public.state_docs legacy
     left join public.state_docs parent on parent.name = %s
    where legacy.name = 'vansh_shortlinks' and legacy.kind = 'value'
      and parent.value is distinct from to_jsonb({_LEGACY_VERSION})
"""
_READ_SHORTLINK_PARTS = f"""
    select key, value from public.state_parts where name = %s and key = any(%s::text[])
    union all
    select '{_IMPORT_KEY}', to_jsonb({_LEGACY_VERSION}) {_LEGACY_CHANGED}
"""


def _shortlink_parts(value: ShortlinkState) -> dict[str, ShortlinkEntry]:
    parts = dict(value.get("links", {}))
    if "retry_at" in value:
        parts[_RETRY_KEY] = {"retry_at": value["retry_at"]}
    return parts


def _ensure_shortlink_parts(conn: psycopg.Connection) -> None:
    conn.execute("""insert into public.state_docs (name, kind) values (%s, 'dict')
                    on conflict (name) do nothing""", (_SHORTLINK_PARTS,))


class ShortlinkImport:
    """A pending legacy snapshot. Reading it leaves all database state untouched."""

    def __init__(self) -> None:
        self.version: str | None = None
        self.parts: dict[str, ShortlinkEntry] = {}


def _merge_pending_parts(stored: dict[str, ShortlinkEntry], incoming: dict[str, ShortlinkEntry]) -> None:
    for key, entry in incoming.items():
        current = stored.get(key)
        if current is None or (
            not current.get("url") and (entry.get("url") or entry.get("retry_at", 0) > current.get("retry_at", 0))
        ):
            stored[key] = entry


def load_shortlink_parts(keys: set[str], legacy: ShortlinkImport) -> ShortlinkState:
    """Read only the requested entries and the shared pause, except during an import."""
    if not keys:
        return {}
    wanted = keys | {_RETRY_KEY}
    with _connect() as conn:
        rows = dict(conn.execute(_READ_SHORTLINK_PARTS, (_SHORTLINK_PARTS, sorted(wanted), _SHORTLINK_PARTS)))
        if rows.pop(_IMPORT_KEY, None) is not None and legacy.version is None:
            row = conn.execute(
                f"select legacy.value, {_LEGACY_VERSION} {_LEGACY_CHANGED}", (_SHORTLINK_PARTS,),
            ).fetchone()
            if row is not None:
                document, legacy.version = row
                snapshot = cast(ShortlinkState, decompress_json(document, MAX_SHORTLINK_BYTES))
                legacy.parts = _shortlink_parts(snapshot)

    _merge_pending_parts(rows, {key: legacy.parts[key] for key in wanted & legacy.parts.keys()})
    retry = rows.pop(_RETRY_KEY, None)
    result: ShortlinkState = {"links": rows}
    if retry is not None:
        result["retry_at"] = retry["retry_at"]
    return result


def save_shortlink_parts(value: ShortlinkState, legacy: ShortlinkImport) -> None:
    """Commit a pending import and this run's changed entries together."""
    parts = legacy.parts.copy()
    _merge_pending_parts(parts, _shortlink_parts(value))
    if not parts and legacy.version is None:
        return
    with _connect() as conn:
        _ensure_shortlink_parts(conn)
        if legacy.version is not None:
            # The marker and the copied entries commit together. Keep the old
            # document for rollback, and leave a concurrent legacy write pending.
            conn.execute("select name from public.state_docs where name = %s for no key update",
                         (_SHORTLINK_PARTS,))
        _merge_shortlink_parts(conn, parts)
        if legacy.version is not None:
            conn.execute(f"""update public.state_docs parent set value = to_jsonb(%s::text), updated_at = now()
                             from public.state_docs legacy where parent.name = %s
                               and legacy.name = 'vansh_shortlinks' and {_LEGACY_VERSION} = %s
                               and parent.value is distinct from to_jsonb(%s::text)""",
                         (legacy.version, _SHORTLINK_PARTS, legacy.version, legacy.version))


def _merge_shortlink_parts(conn: psycopg.Connection, parts: dict[str, ShortlinkEntry]) -> None:
    if not parts:
        return
    # Successful targets are durable. Older writers' failures and pauses can
    # extend a retry deadline, and cannot replace a successful lookup.
    conn.execute("""
        insert into public.state_parts as stored (name, key, value)
        select %s, key, value from jsonb_each(%s::jsonb) order by key
        on conflict (name, key) do update set value = excluded.value, updated_at = now()
        where stored.value is distinct from excluded.value
          and coalesce(stored.value->>'url', '') = ''
          and (coalesce(excluded.value->>'url', '') <> ''
               or coalesce((excluded.value->>'retry_at')::double precision, 0) >
                  coalesce((stored.value->>'retry_at')::double precision, 0))
        """, (_SHORTLINK_PARTS, Jsonb(parts)))
