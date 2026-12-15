# Discord server and notification bot: target design (Sai, Dec 14)

Status: decided direction; not started. Build after the current PRs, with Avy.

## Principle

The **site is the list** of jobs. Discord never posts job listings in channels. The bot only sends **personal DMs** (job matches) and **system alerts**.

## Server layout

| Channel | Who sees it | What goes there |
|---|---|---|
| `#general` | Everyone | Setup: how to link your account and turn on notifications; questions |
| `#announcements` | Everyone (read-only) | Site updates and releases |
| `#alerts` | **Sai and Avy only** | System alerts from the Cloudflare Worker (pipeline/bot/laptop/source failures, all-clear). Webhook, not the bot |

No other channels post anything.

## The bot

- **Per-user DMs only.** When a user joins the server, the bot can DM them.
- **No spam on join.** Joining does not start notifications. The bot sends one welcome DM (or points to `#general`) explaining how to set up.
- **Preferences come from the site.** Users sign in to the site with Discord (we already store `discord_user_id` and `user_preferences`: roles, locations, terms, companies). The bot sends only jobs matching those preferences.
- Commands to pause/resume/stop, and a link to edit preferences on the site.

## Open questions

1. Instant DMs or a digest (e.g. batched every hour / daily) by default? Discord rate-limits DMs; batching also avoids spam.
2. Daily cap per user?
3. A user who joined Discord but never signed in to the site: welcome DM with a sign-in link, nothing else until they do.
4. Legacy bot (`internship-watcher-discord`): retire its channel posting; reuse its delivery/queue code or start fresh on the Supabase data?
5. Where the bot runs (it needs to be always on for commands and joins): a small always-on host vs Cloudflare (interactions via HTTP).

## Pieces

1. Server setup (channels, roles, permissions) — Sai/Avy in Discord.
2. `#alerts` webhook → Cloudflare Worker `DISCORD_WEBHOOK_URL` (part of PR #34 rollout).
3. Bot app (Discord developer portal), token as a secret.
4. Matching job → user from Supabase (new jobs since last send × preferences), send queue with retries and dedup (never DM the same job twice).
5. Site: "Discord notifications" toggle and frequency in settings.
