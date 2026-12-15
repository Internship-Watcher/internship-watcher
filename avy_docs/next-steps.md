# INTRN next steps

Before assigning workers, read the [Pane orchestration plan](orchestration.md).

**Goal:** get students relevant internships quickly, even when the site is closed. The December 13 preview felt fast and polished. Keep the current feed design; prioritize delivery over another redesign.

## Resume here

- PR #29 (`frontend-redesign`) includes search improvements, empty-result suggestions, first-visit navigation fixes and an experimental Watch search option. A watch is local to the device and requires an open feed tab. It is not background push. Polls return at most 100 matches; test large batches before relying on it for complete coverage.
- Start the preview on the PR branch with `cd site && npm run dev -- -H 127.0.0.1 -p 3147`. Check `/?q=swe+california&posted=1h`, a filter change and Back. Counts depend on live listings.
- Keep Latest chronological and For you personalized. For you ranks up to ten untracked roles using private preferences and saves. Verify dismiss/undo, account isolation and tracker persistence before release. See [release checks](../HANDOFF.md#rollout-and-verification) and [site setup](../site/README.md).

## 1. Prove one Discord DM end to end

Start with the owner present. No broadcasts or automatic enrollment.

1. Check the deployed Supabase schema against migrations. Verify Discord identity linking and unlinking, `notify_dm`, company lists and the `notifications` ledger. Confirm what the separate legacy bot already sends; keep it running without duplicating delivery.
2. Offer **Connect Discord → Send test DM → Enable alerts**. Use the verified linked account, never a client-supplied recipient ID. Explain blocked DMs and how to join a shared server if required. Keep bot credentials server-side.
3. Send one owner-approved test with the website closed. Check both the DM and phone notification. Discord accepting a message does not guarantee a phone alert. Verify disabling alerts stops delivery.

## 2. Deliver new matches reliably

- Reuse pipeline ingestion, not a second scraper. Start with opted-in users' selected companies. Persist saved searches per account before promising background alerts for device-only watches.
- Dry-run matching first. Exclude existing listings at opt-in; test delayed ingestion, equal timestamps and batches over 100. Group simultaneous matches without dropping roles.
- Queue by user, job and channel. Claim work safely, recheck consent before sending, respect rate limits and bound retries. Handle ambiguous timeouts separately; a unique ledger row alone cannot prevent duplicate sends.
- Pilot with an allowlist and a delivery off switch. Verify replay, downtime recovery, unlinking and blocked recipients before expanding access.

## 3. Measure speed, then expand

Record publication time when available, first discovery, database commit and provider acceptance separately. Initial target: 95% of immediate alerts accepted within 15 seconds of ingestion at pilot load. Report discovery lag separately; scheduled scans are not a delivery guarantee.

Use those measurements to prioritize faster sources. Next add notification history, opt-in Web Push for closed tabs and optional email digests. Defer native apps and SMS until the pilot shows a need.
