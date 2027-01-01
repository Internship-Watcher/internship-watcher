#!/usr/bin/env python3
"""Fetch matching job postings and synchronize them to Supabase."""
import hashlib
import json
import os
import sys
import time
from datetime import datetime, timezone
from itertools import chain
from pathlib import Path
from urllib.parse import urlsplit

import requests
import psycopg

import cleanup
import db
import state_db
import watcher
import workday_results
from posting_signals import stage_candidates
from project_config import validate_config, workday_link_checks_enabled
from publish_shortlinks import VanshShortlinks
from source_health import (JOB_SOURCE_GROUPS, build_health, health_exit_code,
                           open_jobs_history, source_job_counts)


CONFIG_PATH = Path(__file__).with_name("config.json")
# Job-data numbers the alert Worker checks; None means unknown (failed read).
SOURCE_DATA_FIELDS = ("open_jobs_by_source", "open_jobs_by_source_24h_max")
DATA_FIELDS = ("open_jobs", "open_jobs_24h_max", "newest_first_seen", "postings_snapshot_at", "database_bytes",
               "alerts",
               *SOURCE_DATA_FIELDS)


def monitor_source(record):
    fields = ("ok", "skipped", "failing_since", "laptop_unavailable_since", "unavailable_since")
    if "raw_scan_at" in record:
        fields += ("empty_since", "raw_scan_at", "empty_grace_hours")
    return {key: record[key] for key in fields if key in record}


def eligible_live_jobs(conn, ids, cfg):
    if not ids:
        return set()
    try:
        with conn.transaction():
            rows = conn.execute("""select id, title, location, terms from public.jobs
                                   where id = any(%s::text[]) and closed_at is null""", (sorted(ids),)).fetchall()
    except psycopg.Error as exc:
        print(f"Live-check eligibility lookup failed: {type(exc).__name__}", file=sys.stderr)
        return None
    roles = watcher.board_roles(cfg)
    limited = {watcher.company_board(c) for c in cfg.get("companies", [])
               if c["ats"] == "workday" and c.get("top") is False}
    return {job_id for job_id, title, location, terms in rows
            if (roles is None or job_id.split(":", 2)[1] not in limited or roles.search(title.lower()))
            and watcher.listing_matches({"title": title, "location": location, "terms": terms}, cfg)}


def listed_board_ids(boards, cfg):
    """Board postings we would still list. One changed to another city, season or role counts as gone,
    but one with no title is only missing data."""
    return {job["id"] for board in boards.values() for job in board
            if not job.get("title") or watcher.listing_matches(job, cfg)}


def publish_monitor_health(health):
    """Send only source status/timestamps, never jobs, error bodies or credentials.

    Unconfigured local runs keep working. Partial configuration or failed delivery
    is a pipeline failure; the Worker also detects absence of fresh snapshots.
    """
    url = os.environ.get("PIPELINE_HEALTH_URL", "")
    token = os.environ.get("PIPELINE_HEALTH_TOKEN", "")
    if not url and not token:
        return True
    try:
        parsed = urlsplit(url)
    except ValueError:
        print("Monitor health handoff URL is invalid.", file=sys.stderr)
        return False
    if not url or not token or parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        print("Monitor health handoff is not configured correctly (HTTPS URL and token required).", file=sys.stderr)
        return False
    payload = {
        "last_completed_scan": health.get("last_completed_scan"),
        "sources": {source: monitor_source(record) for source, record in health.get("sources", {}).items()},
    }
    if isinstance(health.get("data"), dict):
        data = health["data"]
        payload["data"] = {key: (source_job_counts(data[key]) if key in SOURCE_DATA_FIELDS else data.get(key))
                           for key in DATA_FIELDS if key not in SOURCE_DATA_FIELDS or key in data}
    for attempt in range(3):
        try:
            response = requests.post(url, json=payload, headers={"Authorization": f"Bearer {token}"},
                                     timeout=20, allow_redirects=False)
            # An older concurrent scan cannot replace a newer snapshot.
            if 200 <= response.status_code < 300 or response.status_code == 409:
                return True
        except (requests.RequestException, OSError):
            pass  # Exception strings can contain the URL or authentication details.
        if attempt < 2:
            time.sleep(2 ** attempt)
    print("Monitor health handoff failed after 3 attempts.", file=sys.stderr)
    return False


def main():
    cfg = json.loads(CONFIG_PATH.read_text())
    validate_config(cfg)

    previous_health = state_db.load_health()
    previous_sources = previous_health.get("sources", {})
    watcher.SOURCE_HEALTH.clear()
    watcher.SOURCE_HEALTH.update(previous_sources)

    previous_loader = watcher.WORKDAY_RESULTS_LOADER
    config_hash = None
    marker = None
    processed_at = None
    previous_workday_matches = 0
    payload_skipped = False
    if cfg.get("workday_source") == "laptop":
        workday_config = {key: value for key, value in cfg.items() if key != "new_grad"}
        config_hash = hashlib.sha256(json.dumps(workday_config, sort_keys=True).encode("ascii")).hexdigest()
        marker = previous_health.get(state_db.WORKDAY_PROCESSED)
        if (isinstance(marker, dict) and marker.get("config_hash") == config_hash
                and type(marker.get("matching_jobs")) is int and marker["matching_jobs"] >= 0):
            try:
                processed_at = workday_results.parse_fetched_at(marker.get("fetched_at"))
                previous_workday_matches = marker["matching_jobs"]
            except ValueError:
                pass

        def load_laptop_results(boards):
            nonlocal payload_skipped
            url = os.environ["DATABASE_URL"]
            if (processed_at is not None
                    and previous_sources.get(watcher.LAPTOP_RESULTS_URL, {}).get("ok") is True
                    and all(type(previous_sources.get(watcher.board_url("workday", board), {}).get("ok")) is bool
                            for board in boards)):
                results = workday_results.read_results_db(url, boards, processed_at=processed_at)
                payload_skipped = isinstance(results, workday_results.UnchangedResults)
                return results
            return workday_results.read_results_db(url, boards)

        watcher.WORKDAY_RESULTS_LOADER = load_laptop_results

    def forget_failed_skip():
        if payload_skipped:
            try:
                state_db.forget_workday_processed(marker)
            except Exception as exc:
                print(f"Workday marker reset failed: {type(exc).__name__}", file=sys.stderr)

    try:
        all_jobs = watcher.discover(cfg)
    except Exception:
        forget_failed_skip()
        raise
    finally:
        watcher.WORKDAY_RESULTS_LOADER = previous_loader
    unchanged_sources = getattr(all_jobs, "unchanged_sources", frozenset())
    workday_unchanged = watcher.LAPTOP_RESULTS_URL in unchanged_sources
    current_sources = {
        url: record for url, record in watcher.SOURCE_HEALTH.items()
        if url in unchanged_sources or record is not previous_sources.get(url)
    }
    now = time.time()

    write_attempted = False
    sync_failed = False
    new_ids: set[str] = set()
    grad_enabled = cfg.get("new_grad", {}).get("enabled", False)
    vansh_internships = cfg.get("vanshb03", {}).get("enabled", False)
    vansh = (VanshShortlinks(include_new_grad=grad_enabled, include_internships=vansh_internships)
             if grad_enabled or vansh_internships else None)
    try:
        aged = getattr(all_jobs, "aged_feed_jobs", ())
        if aged:
            current_ids = {job["id"] for job in all_jobs}
            try:
                known_ids = db.load_known_job_ids({job["id"] for job in aged} - current_ids)
            except Exception as exc:
                print(f"Known listing lookup failed: {type(exc).__name__}", file=sys.stderr)
                known_ids = set()
            all_jobs.extend(job for job in aged if job["id"] in known_ids)
        if vansh is not None:
            vansh.apply_cached(all_jobs)
        write_attempted = True
        db.sync_default_top_companies(cfg)
        feed_seen_ids = getattr(all_jobs, "feed_present_ids", {})
        eligible_ids = {source: set() for source in feed_seen_ids}
        workday_matches = previous_workday_matches if workday_unchanged else 0
        for job in all_jobs:
            if job.get("feed") in eligible_ids:
                eligible_ids[job["feed"]].add(job["id"])
            if config_hash is not None and job.get("feed") == "boards" and job["id"].startswith("workday:"):
                workday_matches += 1
        jobright_checks = getattr(all_jobs, "jobright_checks", {})
        workday_checks = getattr(all_jobs, "workday_checks", {})
        workday_checked_at = getattr(all_jobs, "workday_checked_at", None)
        jobright_live_ids = {job_id for job_id, status in jobright_checks.items() if status == "live"}
        workday_live_ids = {job_id for job_id, status in workday_checks.items() if status == "live"}
        link_removals = {}
        if workday_link_checks_enabled(cfg):
            link_removals = {job_id: check["url"] for job_id, check in getattr(all_jobs, "link_checks", {}).items()
                             if check["status"] == "removed"}
        if link_removals and vansh is not None:
            feed_links = getattr(all_jobs, "workday_link_feed_jobs", ())
            vansh.apply_cached(feed_links)
            for job in chain(all_jobs, feed_links):
                job_id = job["id"]
                if job_id in link_removals and job.get("url") != link_removals[job_id]:
                    del link_removals[job_id]
        laptop_checks_consumed = ("jobright" in feed_seen_ids
                                  or not any(status in ("live", "removed") for status in jobright_checks.values()))
        # Count prior open rows first and commit their closures with the new listings.
        with db.connect() as conn:
            live_eligible_ids = eligible_live_jobs(conn, jobright_live_ids | workday_live_ids, cfg)
            if live_eligible_ids is None:
                laptop_checks_consumed = False
                live_eligible_ids = set()
            db.close_missing_feed_jobs(feed_seen_ids, now, getattr(all_jobs, "feed_inactive_ids", {}),
                                       jobright_missing_grace_days=cfg.get("jobright", {}).get(
                                           "missing_grace_days", db.DEFAULT_JOBRIGHT_MISSING_GRACE_DAYS),
                                       title_excluded_ids=getattr(all_jobs, "feed_title_excluded_ids", {}),
                                       eligible_ids=eligible_ids,
                                       jobright_live_ids=jobright_live_ids,
                                       live_eligible_ids=live_eligible_ids,
                                       jobright_checked_at=workday_checked_at, conn=conn,
                                       workday_link_removals=link_removals)
            if jobright_checks and "jobright" in feed_seen_ids:
                try:
                    with conn.transaction():
                        db.close_confirmed_jobright_jobs(jobright_checks, feed_seen_ids["jobright"],
                                                        now, all_jobs.workday_checked_at, conn=conn)
                except psycopg.Error as exc:
                    # Continue only if the outer transaction survived the savepoint error.
                    if conn.info.transaction_status != psycopg.pq.TransactionStatus.INTRANS:
                        raise
                    laptop_checks_consumed = False
                    print(f"Jobright detail closure failed: {type(exc).__name__}", file=sys.stderr)
            pending_new_ids = db.upsert_jobs(all_jobs, now, conn=conn, workday_checked_at=workday_checked_at,
                                             workday_link_checks=workday_link_checks_enabled(cfg))
        new_ids = pending_new_ids
        boards = getattr(all_jobs, "boards", {})
        board_sources_ok = {
            source for source in boards
            if any(
                company["ats"] + ":" + watcher.company_board(company) == source
                and watcher.SOURCE_HEALTH.get(
                    watcher.board_url(company["ats"], watcher.company_board(company)), {}
                ).get("ok")
                and not watcher.SOURCE_HEALTH.get(
                    watcher.board_url(company["ats"], watcher.company_board(company)), {}
                ).get("truncated")
                for company in cfg.get("companies", [])
            )
        }
        if grad_enabled:
            board_sources_ok.update(source for source in boards if source.startswith(watcher.NEW_GRAD_BOARD_PREFIX)
                                    and source.removeprefix(watcher.NEW_GRAD_BOARD_PREFIX) in board_sources_ok)
        raw_board_seen_ids = {job["id"] for board in boards.values() for job in board}
        board_seen_ids = listed_board_ids(boards, cfg)
        workday_present_ids = {job["id"] for source, board in boards.items()
                               if source.startswith("workday:") and source not in board_sources_ok
                               for job in board}
        workday_present_ids.update(workday_live_ids)
        db.close_missing_jobs(board_sources_ok, board_seen_ids, now,
                              workday_checked_at=workday_checked_at, workday_present_ids=workday_present_ids,
                              workday_live_ids=workday_live_ids,
                              live_eligible_ids=live_eligible_ids,
                              empty_board_sources={source for source in board_sources_ok
                                                   if not boards[source.removeprefix(watcher.NEW_GRAD_BOARD_PREFIX)]})
        removed = {job_id for job_id, status in workday_checks.items() if status == "removed"}
        if removed:
            db.close_confirmed_workday_jobs(removed, raw_board_seen_ids, now, workday_checked_at)
        if os.environ.get("DATABASE_URL"):
            cleanup.run_daily(datetime.now(timezone.utc), delete_jobs=cfg.get("delete_old_jobs", False))
    except Exception as exc:
        print(f"Database pipeline failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        sync_failed = True
    finally:
        # An earlier transaction may have committed before a later failure.
        if write_attempted:
            try:
                db.refresh_feed_snapshot()
            except Exception as exc:
                print(f"Feed snapshot refresh failed: {type(exc).__name__}: {exc}", file=sys.stderr)
                sync_failed = True
    if sync_failed:
        if new_ids:
            stage_candidates(all_jobs, new_ids)
        forget_failed_skip()
        return 1
    resolved_urls: dict[str, str] = {}
    if vansh is not None:
        try:
            resolved_urls = vansh.resolve_after_publish(all_jobs, new_ids, now)
        except Exception as exc:
            print(f"Shortlink sync failed: {type(exc).__name__}: {exc}", file=sys.stderr)
            sync_failed = True
            forget_failed_skip()

    stage_candidates(all_jobs, new_ids, resolved_urls)

    # Cheap reads after this run's writes; a failure is reported as unknown, never fatal.
    data = db.read_data_summary(now)
    open_jobs_hourly = open_jobs_history(previous_health.get("open_jobs_hourly"), data["open_jobs"], now)
    data["open_jobs_24h_max"] = max((n for _, n in open_jobs_hourly), default=None) if data["open_jobs"] is not None else None
    counts = source_job_counts(data.get("open_jobs_by_source"))
    if counts is not None and current_sources.get(watcher.LAPTOP_RESULTS_URL, {}).get("ok") is False:
        counts.pop("workday", None)
    previous_group_history = previous_health.get("open_jobs_by_source_hourly")
    if not isinstance(previous_group_history, dict):
        previous_group_history = {}
    group_history = {group: open_jobs_history(previous_group_history.get(group), (counts or {}).get(group), now)
                     for group in JOB_SOURCE_GROUPS}
    if "open_jobs_by_source" in data:
        data["open_jobs_by_source"] = counts
        data["open_jobs_by_source_24h_max"] = (
            {group: max(n for _, n in group_history[group]) for group in counts} if counts is not None else None
        )

    matching_jobs = len(all_jobs) + (previous_workday_matches if workday_unchanged else 0)
    health = build_health(
        current_sources,
        previous_sources,
        now=now,
        matching_jobs=matching_jobs,
        new_jobs=len(new_ids),
        unchanged_sources=unchanged_sources,
    )
    source_records = {
        # The hourly throttles and Workday block cooldown use these saved timestamps.
        url: {key: record[key] for key in ("ok", "error", "failing_since", "skipped", "last_attempt", "retry_at",
                                           "laptop_unavailable_since", "alert_only", "unavailable_since", "truncated",
                                           "empty_since", "raw_scan_at", "empty_grace_hours", "raw_snapshot_size")
              if key in record}
        for url, record in health["sources"].items()
    }
    health_doc = {
        "last_completed_scan": health["last_completed_scan"],
        "matching_jobs": health["matching_jobs"],
        "new_jobs": health["new_jobs"],
        "successful_sources": health["successful_sources"],
        "failed_sources": health["failed_sources"],
        "stale_failed_sources": health["stale_failed_sources"],
        "sources": source_records,
        "data": data,
        "open_jobs_hourly": open_jobs_hourly,
        "open_jobs_by_source_hourly": group_history,
    }
    # Keep the last observations for the next enable, without publishing them as active sources.
    paused_grad_sources = ({url: previous_sources[url] for url in watcher.NEW_GRAD_FEED_URLS.values()
                            if url in previous_sources} if not grad_enabled else {})
    exit_code = int(sync_failed) or health_exit_code(health)
    completed_stamp = processed_at if workday_unchanged else workday_checked_at
    try:
        if (not exit_code and config_hash is not None and completed_stamp is not None
                and completed_stamp.timestamp() <= now and laptop_checks_consumed
                and current_sources.get(watcher.LAPTOP_RESULTS_URL, {}).get("ok") is True):
            health_doc[state_db.WORKDAY_PROCESSED] = {
                "fetched_at": completed_stamp.isoformat(), "config_hash": config_hash,
                "matching_jobs": workday_matches,
            }
        saved_health = ({**health_doc, "sources": {**paused_grad_sources, **source_records}}
                        if paused_grad_sources else health_doc)
        if state_db.WORKDAY_PROCESSED in health_doc:
            monitor_ok = state_db.save_health(saved_health, confirm=lambda: publish_monitor_health(health_doc))
        else:
            state_db.save_health(saved_health)
            monitor_ok = publish_monitor_health(health_doc)
    except Exception as exc:
        print(f"Database pipeline failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        forget_failed_skip()
        return 1

    print(f"Found {matching_jobs} matching postings, {len(new_ids)} new.")
    sync_status = "shortlink sync failed" if sync_failed else "database sync OK"
    print(
        f"Sources: {health['successful_sources']} OK, {health['failed_sources']} failed "
        f"({health['stale_failed_sources']} stale); {sync_status}."
    )
    for url, record in sorted(source_records.items()):
        if record.get("skipped"):
            print(f"  SKIPPED: {url} — {record.get('error', 'skipped')}")
        elif not record.get("ok"):
            print(f"  FAILED: {url} — {record.get('error', 'unknown error')}")
    return exit_code or int(not monitor_ok)


if __name__ == "__main__":
    sys.exit(main())
