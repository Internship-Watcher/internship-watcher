# Status page

A separate Cloudflare Worker that shows whether each job is running: a current state per component, a 30-day bar of daily status, last run and last success times, source health and incidents.

It holds no secrets. It fetches the pinger's public-safe `GET /status.json`, validates it against a whitelist (`sanitize` in `worker.js`), caches it in memory for 60 seconds and serves `/` (HTML) and `/api/status` (sanitized JSON). If the pinger is unreachable it serves the last good copy for up to 6 hours, marked stale, then a 503. Page views never reach GitHub or Supabase.

`preview.html` is a static render of `sample-status.json`; open it in a browser. Regenerate it with `node build-preview.js`.

## Interface: `GET /status.json` on `internship-pinger` (not yet implemented there)

Public, unauthenticated, JSON. It must contain no tokens, run URLs, log text, webhook URLs or database details. Version 1:

```json
{
  "version": 1,
  "generated_at": "2026-12-14T18:00:00Z",
  "components": [
    {
      "id": "pipeline",
      "name": "Pipeline (pipeline.yml)",
      "state": "operational",
      "last_run_at": "2026-12-14T17:52:00Z",
      "last_success_at": "2026-12-14T17:52:00Z",
      "detail": "Last run succeeded"
    }
  ],
  "days": { "pipeline": ["operational", "..."] },
  "sources": { "ok": 118, "total": 121, "failing": ["Example Co (greenhouse)"] },
  "incidents": {
    "open": [{ "id": "inc-42", "component": "workday-laptop", "title": "Workday laptop heartbeat missing", "started_at": "2026-12-14T11:00:00Z" }],
    "recent": [{ "id": "inc-41", "component": "pipeline", "title": "Pipeline run failed", "started_at": "...", "resolved_at": "..." }]
  }
}
```

- `state` is one of `operational`, `degraded`, `outage`, `unknown`.
- Suggested component ids: `pipeline`, `discord-bot`, `postings`, `pinger`, `workday-laptop`. The laptop heartbeat can come from the newest `workday_results` timestamp that the pinger or pipeline already reads.
- `days[id]` is an array of up to 30 daily states, oldest first, ending with today (UTC). A day is the worst state seen that day, or `unknown` if there was no data. Shorter arrays are left-padded with `unknown`.
- `sources` is the compact summary the pipeline already stores (counts and failing source names only). It may be `null`/omitted.
- `incidents.open` / `recent` come from the pinger's `INCIDENTS` Durable Object; ids are `[A-Za-z0-9_.-]`.
- Unknown fields are dropped. A different `version` is rejected.

## Deploy (run by the owner)

1. Deploy the pinger version that serves `/status.json`.
2. Edit `wrangler.toml`: set `STATUS_URL` to that URL and add a route or custom domain.
3. `cd status-page && npx wrangler deploy`
4. Open the page and check `/api/status`.

No secrets are needed. Tests: `cd status-page && node --test`.
