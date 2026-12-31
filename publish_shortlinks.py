"""Apply cached Vansh URLs before publishing, and resolve misses after publishing."""
from collections.abc import Iterable, Set
from typing import Any

import db
import shortlinks
import state_db


def _job_key(job: dict[str, Any]) -> str | None:
    if job["id"].startswith("vanshb03:"):
        return shortlinks.shortlink_id(job.get("url"))
    return None


class VanshShortlinks:
    def __init__(self) -> None:
        self.links: dict[str, state_db.ShortlinkEntry] = {}
        self.cache: state_db.ShortlinkState = {"links": self.links}
        self.previous_links: dict[str, state_db.ShortlinkEntry] = {}
        self.previous_retry_at = 0.0
        self.requested: set[str] = set()
        self.legacy = state_db.ShortlinkImport()

    def _load(self, keys: set[str]) -> None:
        missing = keys - self.requested
        if not missing:
            return
        stored = state_db.load_shortlink_parts(missing, self.legacy)
        self.requested.update(missing)
        entries = stored.get("links", {})
        self.previous_links.update(entries)
        self.links.update(entries)
        if "retry_at" in stored:
            self.previous_retry_at = max(stored["retry_at"], self.previous_retry_at)
            self.cache["retry_at"] = max(stored["retry_at"], self.cache.get("retry_at", 0))

    def _load_hop(self, key: str) -> None:
        self._load({key})

    def apply_cached(self, jobs: Iterable[dict[str, Any]]) -> None:
        short_jobs = [(job, key) for job in jobs if (key := _job_key(job)) is not None]
        self._load({key for _, key in short_jobs})
        for job, key in short_jobs:
            target = shortlinks.cached_target(key, self.links, self._load_hop)
            if target:
                job["url"] = target

    def resolve_after_publish(self, jobs: Iterable[dict[str, Any]], new_ids: Set[str], now: float) -> dict[str, str]:
        # Copies keep job counts and discovery metadata independent of URL patches.
        pending = {job["id"]: {"id": job["id"], "url": job["url"]}
                   for job in jobs if job["id"] in new_ids and _job_key(job) is not None}
        for stored in db.load_unresolved_vansh_jobs(now):
            # Rows read after publishing supply the current original-URL guard.
            pending[stored["id"]] = stored
        candidates = [job for job in pending.values() if _job_key(job) is not None]
        if not candidates:
            if self.legacy.version is not None:
                state_db.save_shortlink_parts({}, self.legacy)
            return {}

        self._load({key for job in candidates if (key := _job_key(job)) is not None})
        originals = {job["id"]: job["url"] for job in candidates}
        shortlinks.resolve_jobs(candidates, self.cache, load_hop=self._load_hop)
        links = {key: entry for key, entry in self.links.items()
                 if entry != self.previous_links.get(key)}
        delta: state_db.ShortlinkState = {"links": links}
        retry_at = self.cache.get("retry_at", 0)
        if retry_at > self.previous_retry_at:
            delta["retry_at"] = retry_at
        if links or "retry_at" in delta or self.legacy.version is not None:
            state_db.save_shortlink_parts(delta, self.legacy)

        changed = [job for job in candidates if job["url"] != originals[job["id"]]]
        if not changed:
            return {}
        written = db.update_resolved_job_urls(changed, {job["id"]: originals[job["id"]] for job in changed})
        if written:
            db.refresh_feed_snapshot()
        if written == len(changed):
            return {job["id"]: job["url"] for job in changed if job["id"] in new_ids}
        return {}
