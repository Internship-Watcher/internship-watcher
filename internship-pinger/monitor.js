// Durable incident lifecycle. Every external notification has a persisted event ID.
// Discord has no idempotency key: an accepted request whose response is lost can
// still duplicate on retry. Never mark ambiguous/failed delivery as sent.
import { formatNotification } from "./alert-text.js";

export const MINUTE = 60_000;
export const TICK_MS = 10 * MINUTE;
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
    if (p.resolved && incident.confirmed) continue;
    if (p.reference != null) incident.reference = p.reference;
    incident.message = p.message;
    // Structured wording for Discord; absent on incidents persisted before it existed.
    incident.name = p.name; incident.reason = p.reason; incident.link = p.link;
    incident.healthySince = null;
    if (!incident.confirmed && now - incident.firstSeen >= TICK_MS) {
      incident.confirmed = true;
      enqueue(incident, p.key, "Alert", now);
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
    const scope = key === "data/open-jobs-drop" ? "data/open-jobs-drop" : incident.scope;
    const healthy = checked.has(scope) && (!p || (p.resolved && incident.confirmed));
    if (healthy) {
      if (!incident.confirmed) { delete state.incidents[key]; continue; }
      incident.healthySince ??= now;
      if (now - incident.healthySince >= TICK_MS) {
        incident.closedAt = now;
        enqueue(incident, key, "All clear", now);
      }
    } else {
      // Unknown scope is not recovery and cannot complete a previous healthy streak.
      incident.healthySince = null;
    }
    if (incident.closedAt == null && incident.confirmed && !healthy &&
        !incident.outbox.length && incident.lastSent != null && now - incident.lastSent >= HOUR) {
      enqueue(incident, key, "Reminder", now);
    }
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
  incident.outbox.push(entry);
}

export async function deliverPending(state, env, now, save) {
  let ok = true;
  let attempted = 0;
  for (const incident of Object.values(state.incidents)) {
    while (incident.outbox.length) {
      // Bound work per cron invocation. Remaining events stay durable, not lost.
      if (attempted >= 30) return false;
      attempted++;
      const notification = incident.outbox[0];
      // The event id stays in durable state for dedupe; readers only need the alert itself.
      const content = formatNotification(notification);
      let delivered = false;
      if (env.DISCORD_WEBHOOK_URL) {
        try {
          const response = await fetch(env.DISCORD_WEBHOOK_URL, {
            method: "POST", headers: { "Content-Type": "application/json" },
            // flags 4 = SUPPRESS_EMBEDS: links stay clickable without large GitHub preview cards.
            body: JSON.stringify({ content, flags: 4, allowed_mentions: { parse: [] } }),
            signal: AbortSignal.timeout(20_000),
          });
          delivered = response.ok;
          if (!delivered) console.log("alert delivery failed (HTTP)", response.status);
        } catch { console.log("alert delivery failed (network or timeout)"); }
      } else console.log("alert delivery skipped: DISCORD_WEBHOOK_URL is not configured");
      if (!delivered) { ok = false; break; }
      incident.outbox.shift();
      incident.lastSent = now;
      await save();
    }
  }
  return ok;
}
