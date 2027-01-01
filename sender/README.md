# Job alerts

People turn on Discord DMs and phone alerts separately in **Settings → Alerts**. A posting is eligible only if its earliest known copy was first seen after opt-in. The sender checks filters against each copy and records the entire posting group when it queues a digest. A Discord digest lists up to ten matching roles, each linked to its posting, and links to INTRN for the rest. Fewer are listed when their links are too long for one message. The phone guide lives at `/phone-alerts`.

The **Send job alerts** workflow follows a successful **Supabase Job Pipeline** run on the default branch. You can also start it in Actions. Its own run shows any sender failure.

## Set up and roll out

1. Use Node 22.18 or later. The live workflow installs the locked packages with `npm ci`.
2. Apply `20270101000900_alerts.sql` after the earlier migrations, and `20270101001200_alert_retry_kind.sql` after that. Give the `alert_sender` login a password through your database admin setup and save its TLS connection URL as `ALERT_DATABASE_URL` in the GitHub `production` environment.
3. Run the updated pipeline so new jobs carry alert suppression flags. Deploy the updated site to Vercel. Set `SITE_URL` in GitHub to the deployed HTTPS site.
4. For Discord, add the bot to the server with zero guild permissions and save its token as `DISCORD_BOT_TOKEN` in the GitHub `production` environment. To enable Pause and Stop buttons, set `DISCORD_APP_PUBLIC_KEY` in Vercel, set the Discord app’s interactions URL to `https://your-site/api/discord/interactions`, and set `DISCORD_BUTTONS` to `true` in GitHub.
5. For phone alerts, generate one VAPID key pair. Save the private key as `VAPID_PRIVATE_KEY` in the GitHub `production` environment. Set `VAPID_PUBLIC_KEY` and `VAPID_SUBJECT` in GitHub and set the matching `NEXT_PUBLIC_VAPID_PUBLIC_KEY` in Vercel. Use a contact address such as `mailto:alerts@example.org` for the subject. The sender checks that the two keys belong together before it claims anything for phones. If they don't, or if phones refuse every alert, it keeps the digests and the alert Worker reports it in `#alerts`. Redeploy Vercel after changing its variables.
6. Set the repository variable `ALERTS_ENABLED` to `true` and leave the repository variable `DRY_RUN` at its safe default for the first few days. Check that the workflow runs after the pipeline.
7. Set the database allowlist to your test account and check the sender’s database integration on a disposable database before going live. To go live, set `DRY_RUN` to `false` and turn on `sends_enabled` in the database’s `alert_control` row. Try opt-in, test delivery and turning alerts off. Expand the allowlist after checking the results.

## Dry runs and stopping delivery

Each Discord delivery opens a DM for the linked account. If the open fails, the sender records the attempt and applies the retry delay or pauses that account’s alerts. Phone deliveries are checked against the address they will use before sending. The Pause and Stop buttons carry a reference to the account the message was for, and do nothing if that Discord account is now linked to another one.

Dry run exits before opening a database connection. The contract’s `alert_tick_begin` can prune records and recover stale deliveries, and `alert_claim` leases rows and can move cursors, so dry run calls neither function. It checks the runner and workflow wiring. Match estimates are available in Settings. The manual workflow’s **dry_run** option can force a dry run while live delivery is enabled.

To stop delivery immediately, set `sends_enabled` to false in `alert_control`. The sender checks it at the start of the run and again before a delivery attempt. A delivery already in progress may complete. Set `ALERTS_ENABLED` to false to stop starting new runs. Public workflow logs contain counts and fixed codes.

## Messaging new people, and Discord's spam flag

Discord flags a bot that messages many new people quickly. A flagged bot can't join more servers or message anyone it hasn't messaged before. Discord doesn't publish the limit, so the sender opens a new person's DM at most every two seconds and confirms at most 20 people a run. Anyone else waits for the next run, about ten minutes later.

If Discord reports the flag (error 20026), the sender turns `sends_enabled` off and sets `pause_reason` to `bot_flagged`. The message it was sending stays queued. `#alerts` reports it through the pipeline's health report, along with a rejected bot token, a failed run, or a sender that hasn't run for an hour while sending is on.

Sending never turns itself back on. Check the bot in the Discord Developer Portal and appeal there if it's flagged. Once Discord clears it, run:

```sql
update public.alert_control set sends_enabled = true, pause_reason = null where id;
```

## Local checks

Run `npm test` from this folder. The tests use fake database, Discord and push services. `scripts/db_test.sh` also runs the real sender against a throwaway Postgres, once `npm ci` has run here. For a local dry run, use `ALERTS_ENABLED=true npm start`.
