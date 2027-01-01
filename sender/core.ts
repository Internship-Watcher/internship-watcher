import { alertMatcher } from "../site/src/lib/alert-match.ts";
import { cleanListing } from "../site/src/lib/listing-text.ts";
import type { makeDiscord } from "./discord.ts";
import type { makePush } from "./push.ts";
import { accountRef, renderDiscord, renderPhone } from "./render.ts";
import type { Channel, Claim, Database, Delivery, Detail, Job, Problem, Result, Summary, Target } from "./types.ts";

const CLAIM_LIMIT = 100;
const NONCE_WINDOW = 90_000;
const TICK_TIME = 235_000;
const CLAIM_TIME = 110_000;
// A message marked as sending is never retried, so don't start one without time to finish it.
const SEND_TIME = 10_000;
const MAX_CLAIMS = 1_000;
// A rush of sign-ups is what gets a bot flagged as spam. The rest wait for the next run.
const MAX_NEW_PEOPLE = 20;
// Every phone being refused means the key is wrong. Keep the rest of the digests until it is fixed.
const MAX_PHONE_REFUSALS = 3;

type Options = {
  db: Database;
  worker: string;
  site: string;
  discord?: ReturnType<typeof makeDiscord>;
  push?: ReturnType<typeof makePush>;
  buttons?: boolean;
  problem?: Problem;
  dryRun?: boolean;
  now?: () => number;
  log: (summary: Summary) => void;
};

function matchedJobs(claim: Claim, jobs: Job[]): Job[] {
  if (claim.kind !== "jobs") return [];
  const matches = alertMatcher(claim.prefs);
  const members = claim.candidates.flatMap(candidate => {
    const job = jobs[candidate.job];
    return job ? [{ job: cleanListing({ ...job, title: job.title ?? "" }), top: candidate.top }] : [];
  });
  // A copy can connect an identity, a normalized role, and a published posting group.
  const parents = members.map((_, index) => index);
  function root(index: number): number {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }
  const groups = new Map<string, number>();
  const normalize = (value: string | null) => (value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const [index, { job }] of members.entries()) {
    const role = [job.company, job.title, job.location].map(normalize).join("|");
    const keys = ["identity:" + job.identity, "role:" + role];
    if (job.group !== undefined) keys.push("group:" + job.group);
    for (const key of keys) {
      const previous = groups.get(key);
      if (previous === undefined) groups.set(key, index);
      else parents[root(index)] = root(previous);
    }
  }
  const found = new Map<number, Job>();
  for (const [index, { job, top }] of members.entries()) {
    const group = root(index);
    if (matches({ ...job, top }) && !found.has(group)) found.set(group, job);
  }
  return [...found.values()];
}

export async function runTick({ db, worker, site, discord, push, buttons = false, problem, dryRun = false, now = Date.now, log }: Options) {
  if (dryRun) {
    log({ dryRun: true });
    return;
  }
  const summary: Summary = {};
  if (problem) summary.error = problem;
  let phoneRefused = 0;
  const deadline = now() + TICK_TIME;
  let attempted = 0;
  let visited = 0;
  let newPeople = 0;
  let stopped = false;
  let began = false;
  let budget = 0;
  const hasRoom = () => !stopped && attempted < budget && now() < deadline;

  const phoneStopped = () => phoneRefused >= MAX_PHONE_REFUSALS && !summary.phoneSent;
  function canSend(channel: Channel) {
    if (channel === "phone" && phoneStopped()) return false;
    if (channel === "discord" ? discord : push) return true;
    summary.error ??= "channel_not_set_up";
    return false;
  }

  async function deliver(item: Delivery, claimDeadline: number) {
    if (!canSend(item.channel)) return;
    const { deliveryId, payload } = item;
    let started: number | undefined;
    // Opening a DM only checks. Marking it as sending there would lose the message if the run stopped before posting.
    const gate = async (countSend: boolean, checkOnly = false) => {
      const end = started === undefined ? now() + SEND_TIME : now();
      if (!hasRoom() || end >= claimDeadline || end >= deadline || (started !== undefined && now() - started >= NONCE_WINDOW)) {
        return false;
      }
      const checkedAt = now();
      const allowed = await db.alert_begin_send(worker, deliveryId, checkOnly, item.device?.endpoint);
      if (allowed && countSend) {
        started ??= checkedAt;
        attempted++;
        return now() < claimDeadline && now() < deadline && now() - started < NONCE_WINDOW;
      }
      return allowed;
    };
    // Only a confirmation can be someone's first message. Count a retry of unknown kind as one too.
    const newPerson = item.channel === "discord" && (item.kind === undefined || item.kind === "confirm");
    if (newPerson && newPeople >= MAX_NEW_PEOPLE) return;
    let result: Result | null = null;
    let openFailed = false;
    if (item.channel === "discord" && discord && "content" in payload && item.discordUserId) {
      if (newPerson) newPeople++;
      const opened = await discord.open(item.discordUserId, () => gate(false, true), newPerson);
      const channel = "channelId" in opened ? opened.channelId : undefined;
      result = opened.result;
      openFailed = result !== null;
      // Discord is pausing new DMs, so this person was never tried. Leave the message queued as it is.
      if (result?.code === "discord_deferred") {
        stopped ||= Boolean(result.stop);
        return;
      }
      // A DM open cannot deliver a message, so transport failures are safe to retry.
      if (result?.outcome === "uncertain") result = { ...result, outcome: "retry", retryAfterSeconds: 60 };
      if (channel) {
        const message = payload;
        result = await discord.send(channel, message, item.nonce, () => gate(true));
        if (result?.outcome === "uncertain" && hasRoom()) {
          const retried = await discord.send(channel, message, item.nonce, () => gate(true));
          if (retried) {
            // A rejected retry cannot establish whether Discord accepted the first attempt.
            result = { ...retried, outcome: retried.outcome === "sent" ? "sent" : "uncertain" };
          }
        }
      }
    } else if (item.channel === "phone" && push && "tag" in payload && item.device) {
      result = await push(item.device, payload, () => gate(true), item.nonce);
    } else {
      return;
    }

    if (!result) {
      summary.blocked = (summary.blocked ?? 0) + 1;
      return;
    }
    const outcome = result.outcome === "uncertain" ? "unknown" : result.outcome;
    const detail: Detail = { code: result.code };
    if (openFailed) detail.openFailed = true;
    if (result.retryAfterSeconds !== undefined) detail.retryAfterSeconds = result.retryAfterSeconds;
    // Pause first so a failure recording the single delivery cannot leave the invalid token enabled.
    if (result.pause) await db.alert_global_pause(worker, result.pause);
    await db.alert_finish(worker, deliveryId, outcome, detail);
    summary[outcome] = (summary[outcome] ?? 0) + 1;
    if (item.channel === "phone" && outcome === "sent") summary.phoneSent = (summary.phoneSent ?? 0) + 1;
    if (result.code === "push_refused") phoneRefused++;
    stopped ||= Boolean(result.stop);
  }

  async function createAndSend(claim: Claim, jobs: Job[], claimDeadline: number) {
    if (!canSend(claim.channel)) return;
    // Leave the confirmation for the next run instead of queueing it now.
    if (claim.channel === "discord" && claim.kind === "confirm" && newPeople >= MAX_NEW_PEOPLE) return;
    let identities: string[];
    const deliveries: Target[] = [];
    try {
      const matches = matchedJobs(claim, jobs);
      identities = matches.map(job => job.identity);
      if (claim.kind !== "jobs" || matches.length) {
        if (claim.channel === "discord") {
          const payload = renderDiscord(claim.kind, matches, site, buttons ? accountRef(claim.userId) : undefined);
          deliveries.push({ target: "discord", payload });
        } else {
          const payload = renderPhone(claim.kind, matches);
          deliveries.push(...claim.devices.map(device => ({ target: device.id, payload })));
        }
      }
    } catch {
      // One account's unreadable data must not stop everyone after it. Its lease ends with the run.
      summary.claimErrors = (summary.claimErrors ?? 0) + 1;
      return;
    }

    const batch = await db.alert_create_batch(worker, claim.userId, claim.channel, claim.kind, identities, claim.through, deliveries);
    summary.matched = (summary.matched ?? 0) + identities.length;
    for (const row of batch) {
      if (!hasRoom() || now() >= claimDeadline) break;
      const delivery = deliveries.find(({ target }) => target === row.target);
      if (!delivery) continue;
      await deliver({ ...row, payload: delivery.payload, channel: claim.channel, kind: claim.kind, userId: claim.userId,
        discordUserId: claim.discordUserId, device: claim.devices.find(device => device.id === row.target) ?? null }, claimDeadline);
    }
  }

  try {
    const control = await db.alert_tick_begin(worker);
    began = true;
    if (!control.sendsEnabled) {
      summary.disabled = true;
      return;
    }
    budget = control.maxSends;
    if (!hasRoom()) return;

    const retryDeadline = now() + CLAIM_TIME;
    const retries = await db.alert_retries(worker, Math.min(CLAIM_LIMIT, budget));
    for (const item of retries) {
      if (!hasRoom() || now() >= retryDeadline) break;
      await deliver(item, retryDeadline);
    }

    while (hasRoom() && visited < MAX_CLAIMS) {
      const claimDeadline = now() + CLAIM_TIME;
      const limit = Math.min(CLAIM_LIMIT, MAX_CLAIMS - visited, budget - attempted);
      const { jobs, claims, due } = await db.alert_claim(worker, limit);
      if (!due) break;
      visited += due;
      if (claims.length) summary.claims = (summary.claims ?? 0) + claims.length;
      for (const claim of claims) {
        if (!hasRoom() || now() >= claimDeadline) break;
        await createAndSend(claim, jobs, claimDeadline);
      }
      if (due < limit) break;
    }
  } catch {
    summary.error = "tick_failed";
    throw new Error("tick_failed");
  } finally {
    if (phoneRefused && !summary.phoneSent) summary.error ??= "phone_rejected";
    try {
      if (began) await db.alert_tick_end(worker, summary);
    } catch {
      summary.error = "tick_failed";
      throw new Error("tick_failed");
    } finally {
      log(summary);
    }
  }
}
