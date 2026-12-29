"""Build and format scan health without performing network or state writes."""

SOURCE_ALERT_AFTER = 5 * 3600
LAPTOP_RESULTS_ALERT_AFTER = 12 * 3600
# Individual failures are monitored separately, not necessarily failed runs. Either limit counts as a broad outage.
MAX_STALE_SOURCES = 5
BROAD_OUTAGE_FRACTION = 0.10  # stale share of sources that counts as an outage
# Window for the alert Worker's "open jobs fell by more than half" check. A day of
# runs: seasonal decline is gradual and never halves within it, while a broken
# closure sweep or upsert drops the count within one run. The Worker's thresholds
# live in DATA_LIMITS in internship-pinger/worker.js.
OPEN_JOBS_BASELINE_SECONDS = 24 * 3600
JOB_SOURCE_GROUPS = ("greenhouse", "ashby", "lever", "smartrecruiters", "workday",
                     "simplify", "vanshb03", "jobright")


def source_job_counts(value):
    if not isinstance(value, dict):
        return None
    return {group: value[group] for group in JOB_SOURCE_GROUPS
            if type(value.get(group)) is int and 0 <= value[group] <= 2**53 - 1}


def open_jobs_history(previous, open_jobs, now):
    """Hourly [hour_start, max open jobs] buckets covering the last day.

    Kept in the health document the pipeline already loads, so the baseline costs
    no extra query. An unknown count adds nothing; malformed entries are dropped.
    """
    hour = now // 3600 * 3600
    buckets = {}
    for entry in previous if isinstance(previous, list) else []:
        if not isinstance(entry, list) or len(entry) != 2:
            continue
        h, n = entry
        if (isinstance(h, bool) or not isinstance(h, (int, float))
                or not now - OPEN_JOBS_BASELINE_SECONDS < h <= now or h % 3600 != 0
                or isinstance(n, bool) or not isinstance(n, int) or not 0 <= n <= 2**53 - 1):
            continue
        buckets[h] = max(buckets.get(h, 0), n)
    if isinstance(open_jobs, int) and not isinstance(open_jobs, bool) and 0 <= open_jobs <= 2**53 - 1:
        buckets[hour] = max(buckets.get(hour, 0), open_jobs)
    return [[h, buckets[h]] for h in sorted(buckets)]


def build_health(sources, previous_sources, *, now, matching_jobs, new_jobs,
                 pending_deliveries, sync_error, dead_deliveries=0):
    sources = {url: dict(record) for url, record in sources.items()}
    for url, source in sources.items():
        previous = previous_sources.get(url, {})
        unavailable_since = source.get("laptop_unavailable_since")
        if unavailable_since is not None:
            source["ok"] = False
            if now - unavailable_since >= LAPTOP_RESULTS_ALERT_AFTER:
                source.pop("skipped", None)
                source["alert_only"] = True
                source["failing_since"] = unavailable_since
            else:
                source["skipped"] = True
        observed_at = source.pop("raw_scan_at", now)
        raw = source.pop("raw_postings", None)
        source.pop("empty_since", None)
        empty_since = previous.get("empty_since")
        if (isinstance(empty_since, bool) or not isinstance(empty_since, (int, float))
                or not 0 <= empty_since <= now):
            empty_since = None
        if (source.get("ok") and not source.get("skipped") and type(raw) is int and raw >= 0
                and 0 < observed_at <= now):
            if raw:
                empty_since = 0
            elif empty_since == 0:
                empty_since = observed_at
            if empty_since is not None:
                source["raw_scan_at"] = observed_at
        if empty_since is not None:
            source["empty_since"] = empty_since
        # Expected hourly throttling is not downtime. Other skipped boards
        # (blocked or absent from laptop results) still need individual monitoring,
        # without turning a partial outage into a failed pipeline run.
        if source.get("skipped") and source.get("error") != "Workday hourly throttle":
            source["unavailable_since"] = (source.get("unavailable_since")
                                           or previous_sources.get(url, {}).get("unavailable_since") or now)
        elif source.get("ok"):
            source.pop("unavailable_since", None)
        if source.get("skipped"):
            source.pop("failing_since", None)
            if previous_sources.get(url, {}).get("issue"):
                source["issue"] = previous_sources[url]["issue"]
        elif source.get("ok"):
            # Fetchers copy the previous record, so drop outage fields on recovery.
            source.pop("failing_since", None)
            source.pop("issue", None)
        else:
            source["failing_since"] = source.get("failing_since") or previous.get("failing_since") or now
            if previous.get("issue"):
                source["issue"] = previous["issue"]
    failures = sum(not source.get("ok") and not source.get("skipped") for source in sources.values())
    skipped = sum(bool(source.get("skipped")) for source in sources.values())
    stale = sum(not source.get("ok") and not source.get("skipped") and now - source["failing_since"] >= SOURCE_ALERT_AFTER
                for source in sources.values())
    return {
        "last_completed_scan": now,
        "sources": sources,
        "successful_sources": len(sources) - failures - skipped,
        "skipped_sources": skipped,
        "failed_sources": failures,
        "stale_failed_sources": stale,
        "matching_jobs": matching_jobs,
        "new_jobs": new_jobs,
        "pending_deliveries": pending_deliveries,
        "dead_deliveries": dead_deliveries,
        "sync_error": sync_error,
    }


def health_summary(health):
    lines = [
        f"Sources: {health['successful_sources']} OK, {health['failed_sources']} failed "
        f"({health['stale_failed_sources']} down {SOURCE_ALERT_AFTER // 3600}h+); "
        f"pending deliveries: {health['pending_deliveries']}"
        f"{', parked: ' + str(health['dead_deliveries']) if health.get('dead_deliveries') else ''}; sync: {health['sync_error'] or 'OK'}"
    ]
    for url, source in sorted(health["sources"].items()):
        if source.get("skipped"):
            lines.append(f"- {url}: skipped ({source.get('error')})")
        elif not source.get("ok"):
            hours = (health["last_completed_scan"] - source["failing_since"]) / 3600
            lines.append(f"- {url}: {source.get('error')} for {hours:.1f}h")
    return "\n".join(lines)


def health_exit_code(health):
    """Stale sources are tracked as issues and shown in the summary; a broad outage
    (more than MAX_STALE_SOURCES, or BROAD_OUTAGE_FRACTION of sources), stuck
    deliveries, or a sync error fail the run."""
    alert_only = [source for source in health["sources"].values() if source.get("alert_only")]
    stale = health["stale_failed_sources"] - sum(
        not source.get("ok") and not source.get("skipped")
        and health["last_completed_scan"] - source.get("failing_since", health["last_completed_scan"]) >= SOURCE_ALERT_AFTER
        for source in alert_only
    )
    total = health["successful_sources"] + health["failed_sources"] - len(alert_only)
    broad_outage = stale > MAX_STALE_SOURCES or (bool(total) and stale / total >= BROAD_OUTAGE_FRACTION)
    return int(broad_outage or bool(health["sync_error"] or health["pending_deliveries"]))
