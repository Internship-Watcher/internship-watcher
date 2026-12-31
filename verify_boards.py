#!/usr/bin/env python3
"""Check configured company boards, or verify a candidate before adding it."""

import argparse
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

from job_feeds import BOARD_APIS, board_url, company_board, feed_items
from job_utils import load_json
from project_config import validate_config

CONFIG_PATH = Path(__file__).parent / "config.json"
HEADERS = {"User-Agent": "internship-watcher/1.0 (board verification)"}


def check(company, options=None):
    """Return (name, ats, board, job count, error); -1 means verification failed.

    `options` is the company's config entry, so each of its Workday searches is checked too.
    """
    name, ats, board = company
    if ats == "workday":
        from watcher import SOURCE_HEALTH, fetch_workday
        try:
            url = board_url(ats, board)
            options = options or {}
            found = set()
            # One search at a time: a combined read would hide one that fails.
            for search in options.get("workday_searches") or [None]:
                jobs = fetch_workday(board, workday_facets=options.get("workday_facets"),
                                     workday_searches=[search] if search else None)
                health = SOURCE_HEALTH.get(url, {})
                if not health.get("ok"):
                    return name, ats, board, -1, health.get("error")
                found.update(job["id"] for job in jobs)
            return name, ats, board, len(found), None
        except (ValueError, KeyError, TypeError) as exc:
            return name, ats, board, -1, type(exc).__name__
    if ats in ("smartrecruiters", "oracle"):
        from watcher import ATS_FETCHERS, SOURCE_HEALTH
        try:
            url = board_url(ats, board)
        except ValueError as exc:
            return name, ats, board, -1, str(exc)
        jobs = ATS_FETCHERS[ats](board)
        health = SOURCE_HEALTH[url]
        if ats == "oracle" and health["ok"] and health["truncated"]:
            return name, ats, board, -1, "Incomplete Oracle keyword searches"
        return name, ats, board, len(jobs) if health["ok"] else -1, health.get("error")
    try:
        response = requests.get(board_url(ats, board), headers=HEADERS, timeout=15)
        if response.status_code != 200:
            return name, ats, board, -1, f"HTTP {response.status_code}"
        jobs = feed_items(response.json(), BOARD_APIS[ats]["key"])
        if jobs is None:
            return name, ats, board, -1, "Unexpected feed schema"
        return name, ats, board, len(jobs), None
    except (requests.RequestException, ValueError) as exc:
        return name, ats, board, -1, type(exc).__name__


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=CONFIG_PATH,
                        help="Configuration to check (defaults to this repository's config.json)")
    parser.add_argument("--company", action="append", default=[],
                        help="Check this configured company only; repeat for multiple companies")
    parser.add_argument("--candidate", nargs=2, action="append", metavar=("ATS", "BOARD"),
                        help="Verify a new ATS/board pair without editing config.json")
    args = parser.parse_args(argv)

    if args.candidate:
        if args.company:
            parser.error("Use --company or --candidate, not both")
        for ats, board in args.candidate:
            if ats not in BOARD_APIS:
                parser.error("Unsupported ATS: " + ats)
        for ats, board in args.candidate:
            if ats == "workday":
                parts = board.split("/")
                if len(parts) != 3:
                    parser.error("Workday candidate must be TENANT/SITE/HOST")
                try:
                    validate_config({"companies": [{"name": board, "ats": ats, **dict(zip(("tenant", "site", "host"), parts))}]})
                except ValueError as exc:
                    parser.error(str(exc))
        companies = [(board, ats, board) for ats, board in args.candidate]
        options = [None] * len(companies)
    else:
        cfg = load_json(args.config, {})
        validate_config(cfg)
        requested = {name.casefold() for name in args.company}
        available = {company["name"].casefold() for company in cfg["companies"]}
        if requested - available:
            parser.error("Unknown configured companies: " + ", ".join(sorted(requested - available)))
        options = [company for company in cfg["companies"]
                   if not requested or company["name"].casefold() in requested]
        companies = [(company["name"], company["ats"], company_board(company)) for company in options]

    with ThreadPoolExecutor(max_workers=16) as executor:
        results = list(executor.map(check, companies, options))
    failed = 0
    for name, ats, board, count, error in results:
        if error:
            failed += 1
            print(f"FAIL {name}: {ats}:{board} — {error}")
        else:
            print(f"OK   {name}: {ats}:{board} — {count} jobs")
    print(f"Verified {len(results) - failed}/{len(results)} boards; {failed} failed.")
    return int(failed > 0)


if __name__ == "__main__":
    sys.exit(main())
