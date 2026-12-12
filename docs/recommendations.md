# Proposed recommendations for INTRN

Status is planned. The existing feed is chronological. Settings already writes role keywords, locations, terms, exclusions, categories and toggles to `user_preferences`. The current feed reads URL filters and top companies. The first version can use those tables and `user_jobs` without an external model or schema change.

## 1. Establish eligibility and privacy

Read the signed-in user's preferences, company list and application identities on the server. Keep private results out of shared caches. Use the current degree tab and explicit feed filters. Apply inactive-listing rules, role exclusions, the top-companies-only setting and the unknown-term setting before scoring. Keep missing dates and sponsorship evidence distinct from explicit restrictions. Exclude tracked roles from new suggestions using job identity across sources.

Test two separate accounts, signed-out access, unavailable preference reads, empty preferences, duplicate identities, closed postings and conflicting settings. A failed preference read must not silently produce a personalized result.

## 2. Rank candidates and explain the order

Start with a small daily shortlist of up to ten new roles. Evaluate the eligible 45-day candidate pool before selecting the shortlist so older matches can outrank the newest page. Prefer role and category matches, then term, location and preferred company matches. Use overlap with saved roles as a small tie-breaker. Use recency and stable job ID for deterministic ties. Ignore private notes. Return at most two factual reasons per card from the same signals used for ranking.

Check an older strong match against newer weak matches, ties, repeated terms and missing fields. Compare ranking with and without saved history. Measure latency and query volume before adding more signals.

## 3. Integrate an optional For you view

Keep the default feed chronological. Reuse role details and tracker controls. Show reasons such as “Backend · Summer 2027” only when supported. Link to Settings when preferences are empty and offer the full feed when no roles qualify. Keep signed-out browsing available.

Test mobile and desktop, keyboard navigation, saving a result, applying filters and switching accounts. Verify that an application never appears twice under different sources. Run the site tests, lint, type checks and a production build before rollout.

Each step gets a separate commit and a handoff entry with the checks actually performed. The shortlist size and ranking order are initial design choices, open to adjustment after reviewing real examples.
