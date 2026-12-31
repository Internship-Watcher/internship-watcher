"""Configuration validation and shared defaults."""

import re

from job_feeds import BOARD_APIS, oracle_board_parts

DEFAULT_JOBRIGHT_MISSING_GRACE_DAYS = 30
DEFAULT_NEW_GRAD_MAX_AGE_DAYS = 14
NEW_GRAD_FEED_SOURCES = frozenset({"simplify_new_grad", "vanshb03_new_grad"})


def workday_link_checks_enabled(cfg) -> bool:
    return cfg.get("workday_link_checks") is True and cfg.get("vanshb03", {}).get("enabled") is True


def _string_lists(options, keys, prefix=""):
    for key in keys:
        if key in options and (not isinstance(options[key], list)
                               or not all(isinstance(value, str) for value in options[key])):
            raise ValueError(prefix + key + " must be a list of strings")


def _non_negative_integers(options, keys, prefix=""):
    for key in keys:
        if key in options and (type(options[key]) is not int or options[key] < 0):
            raise ValueError(prefix + key + " must be a non-negative integer")


def _booleans(options, keys, prefix=""):
    for key in keys:
        if key in options and not isinstance(options[key], bool):
            raise ValueError(prefix + key + " must be a boolean")


def _validate_workday_facets(facets, option):
    if not isinstance(facets, dict) or not 1 <= len(facets) <= 5 or not all(
            isinstance(key, str) and key.strip() and isinstance(values, list)
            and values and all(isinstance(value, str) and value.strip() for value in values)
            for key, values in facets.items()):
        raise ValueError(option + " must map 1 to 5 non-empty facet IDs to non-empty lists of value IDs")


def _validate_workday_searches(searches):
    if not isinstance(searches, list) or not 1 <= len(searches) <= 5:
        raise ValueError("workday_searches must be a list of 1 to 5 searches")
    for search in searches:
        if (not isinstance(search, dict) or set(search) - {"search_text", "facets"}
                or not isinstance(search.get("search_text"), str)
                or search["search_text"] != search["search_text"].strip()):
            raise ValueError("workday_searches entries need search_text and optional facets")
        if "facets" in search:
            _validate_workday_facets(search["facets"], "workday_searches facets")


def validate_config(cfg):
    if not isinstance(cfg, dict) or not isinstance(cfg.get("companies"), list):
        raise ValueError("config.json must contain a companies list")
    for company in cfg["companies"]:
        if not isinstance(company, dict) or not all(
                isinstance(company.get(key), str) and company[key].strip()
                for key in ("name", "ats")):
            raise ValueError("Every company needs name and ats strings")
        if company["ats"] not in BOARD_APIS:
            raise ValueError("Unsupported ATS: " + company["ats"])
        if "top" in company and type(company["top"]) is not bool:
            raise ValueError("Company top must be true or false")
        if company["ats"] == "workday":
            for key in ("tenant", "site", "host"):
                if not isinstance(company.get(key), str) or not re.fullmatch(r"[A-Za-z0-9_-]+", company[key]):
                    raise ValueError("Workday needs valid tenant, site, and host strings")
            if "max_pages" in company and (type(company["max_pages"]) is not int or not 1 <= company["max_pages"] <= 20):
                raise ValueError("Workday max_pages must be an integer from 1 to 20")
            if "workday_facets" in company and "workday_searches" in company:
                raise ValueError("workday_searches cannot be combined with workday_facets")
            if "workday_facets" in company:
                _validate_workday_facets(company["workday_facets"], "workday_facets")
            if "workday_searches" in company:
                _validate_workday_searches(company["workday_searches"])
            if not re.fullmatch(r"wd[0-9]+", company["host"]):
                raise ValueError("Workday host must look like wd5")
        elif not isinstance(company.get("board"), str) or not company["board"].strip():
            raise ValueError("Every company needs a board string")
        elif company["ats"] == "oracle":
            oracle_board_parts(company["board"])
    _non_negative_integers(cfg, ("dedup_days",))
    _string_lists(cfg, ("terms", "include_keywords", "exclude_keywords", "exclude_locations",
                          "title_exclude"))
    for pattern in cfg.get("title_exclude", []):
        try:
            re.compile(pattern, re.IGNORECASE)
        except re.error as exc:
            raise ValueError("Invalid title_exclude regex: " + str(exc)) from exc
    _booleans(cfg, ("keep_unknown_terms", "delete_old_jobs", "workday_link_checks"))

    for name, list_keys in (("simplify", ("terms", "company_keywords", "include_categories")),
                            ("vanshb03", ()),
                            ("hackedrico", ()),
                            ("jobright", ("repos",))):
        feed = cfg.get(name, {})
        if not isinstance(feed, dict):
            raise ValueError(name + " must be an object")
        _string_lists(feed, list_keys, name + ".")
        for option in ("category_roles", "category_exclude"):
            if option in feed:
                if not isinstance(feed[option], dict):
                    raise ValueError(f"{name}.{option} must map category names to keyword lists")
                for category, words in feed[option].items():
                    _string_lists({category: words}, (category,), f"{name}.{option}.")
        _non_negative_integers(feed, ("max_age_days", "year"), name + ".")
        _booleans(feed, ("enabled",), name + ".")
        if "url" in feed and not isinstance(feed["url"], str):
            raise ValueError(name + ".url must be a string")

    new_grad = cfg.get("new_grad", {})
    if not isinstance(new_grad, dict):
        raise ValueError("new_grad must be an object")
    _booleans(new_grad, ("enabled",), "new_grad.")
    _non_negative_integers(new_grad, ("max_age_days",), "new_grad.")

    usajobs = cfg.get("usajobs", {})
    if not isinstance(usajobs, dict):
        raise ValueError("usajobs must be an object")
    _booleans(usajobs, ("enabled",), "usajobs.")

    grace = cfg.get("jobright", {}).get("missing_grace_days", DEFAULT_JOBRIGHT_MISSING_GRACE_DAYS)
    if type(grace) is not int or grace < 1:
        raise ValueError("jobright.missing_grace_days must be a positive integer")

    if cfg.get("workday_source", "direct") not in ("direct", "laptop"):
        raise ValueError("workday_source must be direct or laptop")
    _validate_alert_channels(cfg.get("alert_channels", []))


def _validate_alert_channels(channels):
    if not isinstance(channels, list):
        raise ValueError("alert_channels must be a list")
    for channel in channels:
        if not isinstance(channel, dict):
            raise ValueError("Each alert channel must be an object")
        if not isinstance(channel.get("name"), str) or not channel["name"]:
            raise ValueError("Each alert channel needs a name")
        if not isinstance(channel.get("webhook_env"), str) \
                or not channel["webhook_env"].startswith("DISCORD_WEBHOOK_"):
            raise ValueError("Alert channel webhook_env must begin DISCORD_WEBHOOK_")
        _string_lists(channel, ("roles", "exclude_roles", "companies", "locations", "terms",
                                "categories"), "Alert channel ")
        if not any(channel.get(key) for key in ("roles", "companies", "locations", "terms",
                                                "categories")):
            raise ValueError(f"Alert channel {channel['name']} needs roles, companies, locations, "
                             "terms, or categories; with none it would repeat every job")
        _booleans(channel, ("keep_unknown_terms",), "Alert channel ")


def _same_company(keyword, name):
    """Config-to-config match: a keyword and a company name, either one a longer form."""
    keyword, name = keyword.lower().strip(), name.lower().strip()
    short, long_ = sorted((keyword, name), key=len)
    return bool(short) and (long_ == short or long_.startswith(short + " "))


def _top_false_names(cfg):
    return [str(c.get("name", "")) for c in cfg.get("companies", []) if not c.get("top", True)]


def default_top_names(cfg):
    """Names for the default top-company list: `top: false` wins over keyword matches."""
    excluded = _top_false_names(cfg)
    names = [c["name"] for c in cfg.get("companies", []) if c.get("top", True)]
    names.extend(k for k in cfg.get("simplify", {}).get("company_keywords", [])
                 if not any(_same_company(k, n) for n in excluded))
    return list(dict.fromkeys(n for n in names if isinstance(n, str) and n))
