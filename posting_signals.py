"""Stage freshly saved job links and publish a bounded, best-effort scan."""
import json
import os
import subprocess
from collections.abc import Collection, Iterable, Mapping
from pathlib import Path
from typing import Any, TypedDict, TypeGuard
from urllib.parse import urlsplit

import psycopg
from psycopg.types.json import Jsonb

from job_feeds import INVALID_DB_TEXT

MAX_CANDIDATES = 2_000
MAX_STORED = 1_000  # about two busy days; the full scan clears the jobs it checked
SIGNAL_HOSTS = frozenset({
    "boards.greenhouse.io", "job-boards.greenhouse.io", "jobs.lever.co", "jobs.ashbyhq.com",
})
SIGNAL_SOURCES = frozenset({"greenhouse", "lever", "ashby"})
OTHER_BOARDS = frozenset({"workday", "jobright", "smartrecruiters", "oracle"})
ROOT = Path(__file__).resolve().parent


class SignalRow(TypedDict):
    job_id: str
    signals: dict[str, str]
    scanned_ms: int


def _valid_signal_row(row: Any) -> TypeGuard[SignalRow]:
    if not isinstance(row, dict) or row.keys() != {"job_id", "signals", "scanned_ms"}:
        return False
    job_id, signals, scanned_ms = row.get("job_id"), row.get("signals"), row.get("scanned_ms")
    if (not isinstance(job_id, str) or not 1 <= len(job_id) <= 512 or INVALID_DB_TEXT.search(job_id)
            or not isinstance(signals, dict) or signals.keys() - {"pay", "sponsorship"}
            or type(scanned_ms) is not int or not 0 < scanned_ms < 2**63):
        return False
    if "sponsorship" in signals and signals["sponsorship"] not in ("mentioned", "welcome"):
        return False
    if "pay" in signals:
        pay = signals["pay"]
        return isinstance(pay, str) and 1 <= len(pay) <= 65 and not INVALID_DB_TEXT.search(pay)
    return True


def _possible_board(job_id: str, url: str) -> bool:
    # Cheap prefilter before starting Node. boardReference validates the actual reference.
    source = job_id.partition(":")[0]
    if source in SIGNAL_SOURCES:
        return True
    if source in OTHER_BOARDS or not url:
        return False
    try:
        return urlsplit(url).hostname in SIGNAL_HOSTS
    except ValueError:
        return False


def stage_candidates(jobs: Iterable[Mapping[str, Any]], new_ids: Collection[str],
                     resolved_urls: Mapping[str, str] | None = None) -> None:
    target = os.environ.get("POSTING_CANDIDATES")
    if not target or not new_ids:
        return
    try:
        new_urls = {job["id"]: job.get("url") or "" for job in jobs if job["id"] in new_ids}
        if resolved_urls:
            new_urls.update((job_id, url) for job_id, url in resolved_urls.items() if job_id in new_ids)
        candidates = [{"id": job_id, "url": url} for job_id, url in new_urls.items()
                      if _possible_board(job_id, url)][:MAX_CANDIDATES]
        if candidates:
            path = Path(target)
            temporary = path.with_suffix(".tmp")
            temporary.write_text(json.dumps(candidates), encoding="utf-8")
            temporary.replace(path)
    except Exception as exc:
        print(f"Posting signal candidates could not be staged: {type(exc).__name__}.")


def lock_signals(conn: psycopg.Connection) -> None:
    conn.execute("select id from public.posting_signal_state where id for update")


def _record_publication(conn: psycopg.Connection, *, changed: bool, full: bool = False) -> None:
    conn.execute("""
        update public.posting_signal_state
           set version = version + %s, published_ms = stamp.ms,
               full_published_ms = case when %s then stamp.ms else full_published_ms end
          from (select greatest(published_ms + 1, floor(extract(epoch from clock_timestamp()) * 1000)::bigint) as ms
                  from public.posting_signal_state where id) as stamp
         where id
    """, (int(changed), full))


def _prune(conn: psycopg.Connection, started: int = 0, checked_ids: Collection[str] = ()) -> int:
    return conn.execute("""
        delete from public.posting_signals
         where scanned_ms <= extract(epoch from statement_timestamp() - interval '48 hours') * 1000
            or (scanned_ms < %s and job_id = any(%s::text[]))
    """, (started, list(checked_ids))).rowcount


def clean_signals(conn: psycopg.Connection, started: int, checked_ids: Collection[str]) -> None:
    """Called after locking the signal version in the snapshot publication transaction."""
    changed = _prune(conn, started, checked_ids) > 0
    _record_publication(conn, changed=changed, full=True)


def write_signals(conn: psycopg.Connection, rows: list[SignalRow]) -> int:
    if not rows:
        return 0
    with conn.transaction():
        lock_signals(conn)
        stored = conn.execute("""
            insert into public.posting_signals as old (job_id, signals, scanned_ms)
            select job_id, signals, scanned_ms
              from jsonb_to_recordset(%s) as r(job_id text, signals jsonb, scanned_ms bigint)
            on conflict (job_id) do update
              set signals = excluded.signals, scanned_ms = excluded.scanned_ms
            where old.scanned_ms < excluded.scanned_ms
        """, (Jsonb(rows),)).rowcount
        expired = _prune(conn)
        excess = conn.execute("""
            delete from public.posting_signals where job_id in (
                select job_id from public.posting_signals order by scanned_ms desc, job_id desc offset %s
            )
        """, (MAX_STORED,)).rowcount
        if stored or expired or excess:
            _record_publication(conn, changed=True)
    return stored


def run() -> None:
    eligible = attempted = checked = failed = stored = rejected = 0
    error = "none"
    try:
        target = os.environ.get("POSTING_CANDIDATES")
        if target and Path(target).is_file():
            output = subprocess.run(
                ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "site/scripts/scan-new-postings.mjs", str(target)],
                cwd=ROOT, capture_output=True, text=True, timeout=40, check=True,
                env={key: value for key, value in os.environ.items() if key != "DATABASE_URL"},
            )
            result = json.loads(output.stdout)
            eligible, attempted, checked, failed = (result[key] for key in ("eligible", "attempted", "checked", "failed"))
            rows: list[SignalRow] = []
            seen: set[str] = set()
            for row in result["rows"]:
                if not _valid_signal_row(row) or row["job_id"] in seen:
                    rejected += 1
                    continue
                rows.append(row)
                seen.add(row["job_id"])
            if rows:
                with psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=3, prepare_threshold=None,
                                     options="-c statement_timeout=2000 -c lock_timeout=1000") as conn:
                    written = write_signals(conn, rows)
                stored = written
    except Exception as exc:
        error = type(exc).__name__
    print(f"Posting signals: {eligible} eligible, {attempted} attempted, {checked} checked, "
          f"{stored} stored, {rejected} rejected, {failed} failed requests, "
          f"{eligible - checked} left for the full scan, error={error}.")


if __name__ == "__main__":
    run()
