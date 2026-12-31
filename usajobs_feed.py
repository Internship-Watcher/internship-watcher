"""Read the USAJOBS title searches and validate each page before using it."""
import re
from dataclasses import dataclass
from datetime import datetime
from zoneinfo import ZoneInfo

import requests

from job_feeds import INVALID_DB_TEXT

URL = "https://data.usajobs.gov/api/search"
# USAJOBS matches whole words, so "intern" misses "internship". Few titles say it, so that search may be empty.
SEARCHES = ("intern", "internship", "student trainee")
MAY_BE_EMPTY = "internship"
PAGE_SIZE = 500
MAX_PAGES = 2
TIMEOUT = 20
READ_INTERVAL = 3600

_EASTERN = ZoneInfo("America/New_York")
_ID = re.compile(r"[0-9]{1,32}")
_INTERNSHIP = re.compile(r"\b(?:internships?|interns?|co-ops?|student trainees?)\b", re.I)
_INTERN = re.compile(r"\bintern(?:ship)?s?\b", re.I)
_EXCLUDED = re.compile(r"\b(?:high[\s-]+school|office automation)\b", re.I)
_BARE_TRAINEE = re.compile(r"student trainee\s*\((.+)\)", re.I)
_TECH_SERIES = {"2299", "0899", "1599"}


@dataclass(frozen=True)
class Posting:
    id: str
    title: str
    company: str
    location: str
    posted_at: float
    closes_at: float
    series: frozenset[str]

    def internship_title(self, roles: re.Pattern[str] | None) -> str | None:
        if not _INTERNSHIP.search(self.title) or _EXCLUDED.search(self.title):
            return None
        if not (_TECH_SERIES & self.series or (roles and roles.search(self.title.lower()))):
            return None

        title = self.title
        if title.isupper():
            title = re.sub(r"(?<=\s)(And|For|Of|The)\b", lambda word: word[0].lower(), title.title())
        trainee = _BARE_TRAINEE.fullmatch(title)
        if trainee and not _INTERN.search(title):
            title = f"{trainee[1]} Intern (Student Trainee)"
        return title


def _timestamp(value: str) -> float:
    stamp = datetime.fromisoformat(value)
    # USAJOBS returns announcement times without an offset.
    return (stamp if stamp.tzinfo else stamp.replace(tzinfo=_EASTERN)).timestamp()


def _posting(item) -> Posting:
    job_id = item["MatchedObjectId"]
    if not isinstance(job_id, str) or not _ID.fullmatch(job_id):
        raise ValueError("Invalid posting ID")
    data = item["MatchedObjectDescriptor"]
    title, company, location = (data[key] for key in ("PositionTitle", "OrganizationName", "PositionLocationDisplay"))
    if (any(not isinstance(value, str) or INVALID_DB_TEXT.search(value) for value in (title, company, location))
            or not title.strip() or not company.strip()):
        raise ValueError("Invalid posting text")
    categories = data["JobCategory"]
    if not isinstance(categories, list) or any(not isinstance(category["Code"], str) for category in categories):
        raise ValueError("Invalid job categories")
    return Posting(f"usajobs:{job_id}", title.strip(), company, location,
                   _timestamp(data["PublicationStartDate"]), _timestamp(data["ApplicationCloseDate"]),
                   frozenset(category["Code"] for category in categories))


def search(title: str, email: str, key: str) -> tuple[dict[str, Posting], str | None]:
    """Return the valid pages and an error if the search cannot confirm absences."""
    headers = {"Host": "data.usajobs.gov", "User-Agent": email, "Authorization-Key": key}
    rows: dict[str, Posting] = {}
    expected_total = None
    for page in range(1, MAX_PAGES + 1):
        try:
            result = requests.get(URL, headers=headers, timeout=TIMEOUT, allow_redirects=False,
                                  params={"PositionTitle": title, "Page": page, "ResultsPerPage": PAGE_SIZE})
            if result.status_code != 200:
                return rows, f"HTTP {result.status_code}"
            payload = result.json()["SearchResult"]
            items = payload["SearchResultItems"]
            total = payload["SearchResultCountAll"]
            count = payload["SearchResultCount"]
            if (type(total) is not int or total < 0 or (total == 0 and title != MAY_BE_EMPTY) or type(count) is not int
                    or not isinstance(items, list) or len(items) != count
                    or count != min(PAGE_SIZE, total - len(rows))
                    or (expected_total is not None and total != expected_total)):
                return rows, "Empty or incomplete USAJOBS search"
            batch = {row.id: row for row in map(_posting, items)}
            if len(batch) != count or rows.keys() & batch.keys():
                return rows, "Duplicate USAJOBS posting ID"
        except requests.RequestException:
            # Request errors can include headers or server text. Keep only a fixed message.
            return rows, "USAJOBS request failed"
        except (KeyError, TypeError, ValueError, OverflowError, OSError):
            return rows, "Malformed USAJOBS search"
        rows.update(batch)
        expected_total = total
        if len(rows) == total:
            return rows, None
    return rows, "USAJOBS search exceeded the page limit"
