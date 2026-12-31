"""Public board endpoints and feed-shape validation shared by scans and checks."""

import re
from urllib.parse import quote, urlencode

BOARD_APIS = {
    "workday": {
        "url": "https://{tenant}.{host}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/jobs",
        "key": "jobPostings",
    },
    "greenhouse": {
        "url": "https://boards-api.greenhouse.io/v1/boards/{board}/jobs",
        "key": "jobs",
    },
    "lever": {
        "url": "https://api.lever.co/v0/postings/{board}?mode=json",
        "key": None,
    },
    "ashby": {
        "url": "https://api.ashbyhq.com/posting-api/job-board/{board}",
        "key": "jobs",
    },
    "oracle": {
        "url": "https://{host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions",
        "key": "items",
    },
    "smartrecruiters": {
        "url": "https://api.smartrecruiters.com/v1/companies/{board}/postings",
        "key": "content",
    },
}


_DNS_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_ORACLE_HOST = re.compile(rf"(?:{_DNS_LABEL}\.)+oraclecloud\.com")


def oracle_board_parts(board: str) -> tuple[str, str]:
    host, _, site = board.partition("/")
    if (len(host) > 253 or not _ORACLE_HOST.fullmatch(host)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", site)):
        raise ValueError("Oracle board must be HOST/SITE with an .oraclecloud.com host")
    return host, site


def company_board(company):
    """Return the common board identifier for any configured company."""
    if company["ats"] == "workday":
        return "/".join(company[key] for key in ("tenant", "site", "host"))
    return company["board"]


def board_url(ats, board):
    if ats == "workday":
        tenant, site, host = board.split("/")
        return BOARD_APIS[ats]["url"].format(tenant=tenant, site=site, host=host)
    if ats == "oracle":
        host, site = oracle_board_parts(board)
        endpoint = BOARD_APIS[ats]["url"].format(host=host)
        return endpoint + "?" + urlencode({"finder": f"findReqs;siteNumber={site}"})
    if ats == "smartrecruiters":
        board = quote(board, safe="")
    return BOARD_APIS[ats]["url"].format(board=board)


def feed_items(data, key=None, *, allow_bad_rows=False):
    """Return job records, or None for a malformed feed; an empty list is valid."""
    if key is not None:
        if not isinstance(data, dict):
            return None
        data = data.get(key)
    if not isinstance(data, list):
        return None
    if not allow_bad_rows and not all(isinstance(job, dict) and job.get("id") is not None for job in data):
        return None
    return data


INVALID_DB_TEXT = re.compile(r"[\x00\ud800-\udfff]")


def valid_posting_id(value):
    return type(value) is int or (isinstance(value, str) and bool(value.strip())
                                  and not INVALID_DB_TEXT.search(value))


def board_text(value):
    if value is None:
        return ""
    if not isinstance(value, str) or INVALID_DB_TEXT.search(value):
        raise ValueError("Invalid board text")
    return value
