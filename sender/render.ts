import { createHash } from "node:crypto";
import type { DiscordPayload, Job, Kind, PhonePayload } from "./types.ts";

const MAX_ROLES = 10;
const MAX_CONTENT = 2_000;
const MAX_LINK = 512;

function cleanText(value: string | null): string {
  return (value ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
}

function clip(value: string, length: number): string {
  if (value.length <= length) return value;
  return value.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function escapeDiscord(value: string): string {
  return value.replace(/[\\`*_{}\[\]()<>#+\-.!|~]/g, "\\$&")
    .replace(/@/g, "@\u200b").replace(/:/g, ":\u200b");
}

function roleLines(jobs: Job[], limit: number): string[] {
  const lines = jobs.slice(0, MAX_ROLES).map(({ title, company }) =>
    clip(cleanText(company), Math.floor(limit / 3)) + " · " + clip(cleanText(title), Math.floor(limit * 2 / 3)));
  if (jobs.length > MAX_ROLES) lines.push(`and ${jobs.length - MAX_ROLES} more`);
  return lines;
}

function applyLink(value: string): string | null {
  try {
    const url = new URL(value);
    // Parsing percent-encodes spaces and angle brackets, so the link cannot end early.
    if ((url.protocol === "https:" || url.protocol === "http:") && !/[<>\s]/.test(url.href)) return url.href;
  } catch { /* Not a link: show the title alone. */ }
  return null;
}

/** Up to ten roles whose titles link to the posting. Whatever does not fit in `room` is counted at the end. */
function linkedRoles(jobs: Job[], room: number): string[] {
  const lines: string[] = [];
  const more = (shown: number) => `and ${jobs.length - shown} more`;
  let used = 0;
  for (const { company, title, url } of jobs.slice(0, MAX_ROLES)) {
    const label = clip(escapeDiscord(cleanText(title)), 100) || "Untitled role";
    const link = applyLink(url);
    const role = link && link.length <= MAX_LINK ? `[${label}](<${link}>)` : label;
    const line = clip(escapeDiscord(cleanText(company)), 50) + " · " + role;
    // Keep room for the closing count unless this is the last role.
    const reserve = lines.length + 1 < jobs.length ? more(0).length + 1 : 0;
    if (used + line.length + 1 + reserve > room) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (jobs.length > lines.length) lines.push(more(lines.length));
  return lines;
}

function intro(kind: Kind, count: number): string {
  if (kind === "confirm") return "INTRN alerts are on. You’ll get new roles that match your settings.";
  if (kind === "test") return "This is a test from INTRN. Your alerts are working.";
  return count === 1 ? "1 new role matches your settings" : `${count} new roles match your settings`;
}

/** Ties a message's buttons to the account it was sent for. The database computes the same value. */
export function accountRef(userId: string): string {
  return createHash("sha256").update(userId).digest("hex").slice(0, 32);
}

/** `account` adds the buttons. */
export function renderDiscord(kind: Kind, jobs: Job[], site: string, account?: string): DiscordPayload {
  const settings = site + "/settings#alerts";
  const footer = kind === "jobs" ? `<${site}/> · <${settings}>` : `<${settings}>`;
  const heading = intro(kind, jobs.length);
  const roles = linkedRoles(jobs, MAX_CONTENT - heading.length - footer.length - 2);
  const content = [heading, ...roles, footer].join("\n");
  const payload: DiscordPayload = { content, allowed_mentions: { parse: [] }, flags: 4 };
  if (account) payload.components = [{ type: 1, components: [
    { type: 2, style: 2, label: "Pause for a week", custom_id: "alerts:pause_week:" + account },
    { type: 2, style: 2, label: "Stop alerts", custom_id: "alerts:stop:" + account },
    { type: 2, style: 5, label: "Alert settings", url: settings },
  ] }];
  return payload;
}

export function renderPhone(kind: Kind, jobs: Job[]): PhonePayload {
  return {
    title: kind === "jobs" ? intro(kind, jobs.length) : "INTRN alerts",
    body: kind === "jobs" ? roleLines(jobs, 73).join("\n") : intro(kind, jobs.length),
    url: kind === "jobs" ? "/" : "/settings#alerts",
    tag: "intrn-alerts",
  };
}
