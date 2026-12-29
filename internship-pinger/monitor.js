// Durable incident lifecycle. Every external notification has a persisted event ID.
// Discord has no idempotency key: an accepted request whose response is lost can
// still duplicate on retry. Never mark ambiguous/failed delivery as sent.
import { formatNotification, quietBoardBatch } from "./alert-text.js";

export const MINUTE = 60_000;
export const TICK_MS = 10 * MINUTE;
export const MAX_DELIVERIES = 14;
const HOUR = 60 * MINUTE;
const RETENTION = 7 * 24 * HOUR;

export function emptyState() {
  return { incidents: {}, lastTick: null, result: null };
}

export function reconcile(state, observations, checked, now) {
  const active = new Map(observations.map((p) => [p.key, p]));
  for (const p of observations) {
    let incident = state.incidents[p.key];
    // Resolved historical run failures must first be reported, even if a later
    // run already succeeded between polls. Their tombstones prevent replay.
    if (incident?.closedAt != null && p.historical) continue;
    if (incident?.closedAt != null) {
      if (incident.outbox.some((entry) => entry.kind === "All clear") && !p.resolved) {
        incident.outbox = incident.outbox.filter((entry) => entry.kind !== "All clear");
        delete incident.closedAt;
      } else {
        if (incident.outbox.length) continue;
        delete state.incidents[p.key];
        incident = null;
      }
    }
    if (!incident) {
      incident = state.incidents[p.key] = { scope: p.scope, message: p.message,
        firstSeen: now, confirmed: false, healthySince: null, lastSent: null,
        sequence: 0, outbox: [], historical: !!p.historical, historicalAt: p.historicalAt };
    }
    if (p.historicalAt != null) incident.historicalAt = p.historicalAt;
    if (p.attemptRecovered) incident.attemptRecovered = true;
    if (p.resolved && incident.confirmed) {
      incident.outbox = incident.outbox.filter((entry) => entry.kind !== "Reminder");
      continue;
    }
    if (p.reference != null) incident.reference = p.reference;
    if (p.checkedIntermittently) incident.checkedIntermittently = true;
    if (p.quietBoard) incident.quietBoard = p.quietBoard;
    incident.message = p.message;
    // Structured wording for Discord; absent on incidents persisted before it existed.
    incident.name = p.name; incident.reason = p.reason; incident.link = p.link;
    incident.healthySince = null;
    if (!incident.confirmed) {
      if (p.confirmAfterTicks) incident.observedTicks = (incident.observedTicks ?? 0) + 1;
      if (now - incident.firstSeen >= TICK_MS &&
          (!p.confirmAfterTicks || incident.observedTicks >= p.confirmAfterTicks)) {
        incident.confirmed = true;
        enqueue(incident, p.key, "Alert", now);
      }
    }
  }
  for (const [key, incident] of Object.entries(state.incidents)) {
    if (incident.closedAt != null) {
      if (!incident.outbox.length && now - incident.closedAt > RETENTION) delete state.incidents[key];
      continue;
    }
    const p = active.get(key);
    // Existing drop incidents retain their stored scope, but clearing them requires
    // a positive count and a valid baseline; zero or unknown is not recovery.
    // Freshness incidents from older Workers used the full history's scope.
    const freshness = /^[^/]+\/[^/:]+:[^/]+\/(?:freshness|success-timestamp)$/.test(key);
    let scope = incident.scope;
    if (key === "data/open-jobs-drop") scope = key;
    if (freshness) scope = key.slice(0, key.lastIndexOf("/")) + "/freshness";
    const healthy = (p?.historical && p.resolved && incident.confirmed) ||
      (checked.has(scope) && (!p || (p.resolved && incident.confirmed)));
    if (healthy) {
      if (!incident.confirmed) { delete state.incidents[key]; continue; }
      incident.healthySince ??= now;
      if (now - incident.healthySince >= TICK_MS) {
        incident.closedAt = now;
        enqueue(incident, key, "All clear", now);
      }
    } else if (p || !incident.checkedIntermittently) {
      // Unknown scope is not recovery and cannot complete a previous healthy streak,
      // except for sources that normally go unchecked between scans (304s, throttling).
      incident.healthySince = null;
    }
    if (incident.closedAt == null && incident.confirmed && !healthy &&
        (p || (!incident.checkedIntermittently && !freshness)) &&
        !incident.outbox.length && incident.lastSent != null && now - incident.lastSent >= HOUR) {
      enqueue(incident, key, "Reminder", now);
    }
  }
}

// A removed workflow or board can never be seen recovering, so its open incident would
// remind forever. Drop it quietly: removal is not recovery. Boards get 30 minutes, in
// case one report is incomplete. `sources` is null when the report is stale or empty.
export function retire(state, targetKeys, sources, now) {
  for (const [key, incident] of Object.entries(state.incidents)) {
    const target = /^[^/]+\/[^/:]+:[^/]+(?=\/)/.exec(key)?.[0];
    if (target && !targetKeys.has(target)) { delete state.incidents[key]; continue; }
    const source = /^(?:quiet-)?source\/(.+)$/s.exec(key)?.[1];
    if (!source || !sources) continue;
    if (Object.hasOwn(sources, source)) delete incident.missingSince;
    else if (now - (incident.missingSince ??= now) >= 30 * MINUTE) delete state.incidents[key];
  }
}

function enqueue(incident, key, kind, now) {
  const id = `${key}:${incident.firstSeen}:${++incident.sequence}`;
  const entry = { id, kind, message: incident.message, createdAt: now };
  // Everything the message needs is fixed at enqueue, so a retried event sends identical text.
  if (incident.name && incident.reason) {
    Object.assign(entry, { name: incident.name, reason: incident.reason },
      incident.link ? { link: incident.link } : {}, incident.historical ? { historical: true } : {});
  }
  if (kind === "Reminder") entry.durationMs = now - incident.firstSeen;
  if (kind === "All clear") entry.durationMs = (incident.healthySince ?? now) - incident.firstSeen;
  if (incident.quietBoard) entry.quietBoard = incident.quietBoard;
  incident.outbox.push(entry);
}

export async function deliverPending(state, env, now, save, send, available = MAX_DELIVERIES) {
  let ok = true;
  let attempted = 0;
  const limit = Math.min(MAX_DELIVERIES, available);
  // Slots are limited, so new alerts and all-clears go before reminders, and each kind
  // goes oldest first. Otherwise a long outage's reminders could hold back a new alert.
  const incidents = Object.values(state.incidents).filter(({ outbox }) => outbox.length).sort((a, b) =>
    (a.outbox[0].kind === "Reminder") - (b.outbox[0].kind === "Reminder") ||
    a.outbox[0].createdAt - b.outbox[0].createdAt);
  const deferred = new Set();
  for (const incident of incidents) {
    while (incident.outbox.length) {
      const first = incident.outbox[0];
      if (deferred.has(first.id)) break;
      const batch = first.quietBoard ? incidents.filter(({ outbox }) =>
        outbox[0]?.quietBoard && outbox[0].kind === first.kind && !deferred.has(outbox[0].id)) : [];
      const recipients = batch.length > 10 ? batch : [incident];
      // Bound work per cron invocation. Remaining events stay durable, not lost.
      if (attempted >= limit) return false;
      attempted++;
      const notification = recipients.length > 1 ? quietBoardBatch(recipients.map(({ outbox }) => outbox[0])) : first;
      // The event id stays in durable state for dedupe; readers only need the alert itself.
      const content = formatNotification(notification);
      let delivered = false;
      if (env.DISCORD_WEBHOOK_URL) {
        try {
          const response = await send(env.DISCORD_WEBHOOK_URL, {
            method: "POST", headers: { "Content-Type": "application/json" },
            // flags 4 = SUPPRESS_EMBEDS: links stay clickable without large GitHub preview cards.
            body: JSON.stringify({ content, flags: 4, allowed_mentions: { parse: [] } }),
            signal: AbortSignal.timeout(20_000), redirect: "manual",
          });
          delivered = response.ok;
          if (!delivered) console.log("alert delivery failed (HTTP)", response.status);
        } catch { console.log("alert delivery failed (network or timeout)"); }
      } else console.log("alert delivery skipped: DISCORD_WEBHOOK_URL is not configured");
      if (!delivered) {
        ok = false;
        for (const member of recipients) deferred.add(member.outbox[0].id);
        break;
      }
      for (const member of recipients) {
        member.outbox.shift();
        member.lastSent = now;
      }
      await save();
    }
  }
  return ok;
}
