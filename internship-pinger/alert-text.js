// Human wording for Discord #alerts. Friendly names live here so `/status.json`
// can reuse them. Keys are `<repo name>:<workflow file>` (owner left out, so an org
// move keeps the name), plus `sources` and `config` for non-workflow checks.
export const ALERT_NAMES = Object.freeze({
  "internship-watcher:pipeline.yml": "Pipeline",
  "internship-watcher:postings.yml": "Website postings refresh",
  "internship-watcher:website.yml": "Website checks",
  "internship-watcher:test.yml": "Tests",
  "internship-watcher-discord:watch.yml": "Discord bot (legacy)",
  sources: "Job sources",
  data: "Job data",
  config: "Alert Worker config",
});

const MAX_CONTENT = 1950;
const MINUTE = 60_000;

/** Friendly name for a workflow target, or null when it has none (caller keeps its label). */
export function displayName(repo, workflow) {
  return ALERT_NAMES[`${String(repo).split("/").pop()}:${workflow}`] ?? null;
}

/** "45 min", "1 h 10 min", "14 h", "2 d 3 h". */
export function formatDuration(ms) {
  const minutes = Math.max(0, Math.floor(ms / MINUTE));
  if (minutes < 60) return `${minutes} min`;
  const days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60), mins = minutes % 60;
  if (days) return hours ? `${days} d ${hours} h` : `${days} d`;
  return mins ? `${hours} h ${mins} min` : `${hours} h`;
}

/** Discord renders <t:…:f> in each reader's own time zone. */
export function discordTime(ms) {
  return `<t:${Math.floor(ms / 1000)}:f>`;
}

export const JOB_SOURCE_NAMES = Object.freeze({
  greenhouse: "Greenhouse", ashby: "Ashby", lever: "Lever", smartrecruiters: "SmartRecruiters",
  oracle: "Oracle", workday: "Workday", simplify: "SimplifyJobs", vanshb03: "vanshb03", hackedrico: "HackedRico", jobright: "Jobright",
  usajobs: "USAJOBS",
});

const BOARD_NAMES = new Map([
  ["shieldai", "Shield AI"], ["nvidia", "NVIDIA"],
  ["edbz", "Texas Instruments"], ["egup", "Vertiv"], ["fa-etbx-saasfaprod1", "Navy Federal"],
  ["fa-evmr-saasfaprod1", "Nokia"],
]);
const titleWords = (value) => value.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());

export function quietSourceName(source, list) {
  try {
    const url = new URL(source), parts = url.pathname.split("/").filter(Boolean);
    if (list) {
      const [owner] = parts;
      if (owner === "SimplifyJobs") return "SimplifyJobs";
      if (owner === "vanshb03") return "vanshb03";
      if (owner === "HackedRico") return "HackedRico";
      if (url.hostname === "data.usajobs.gov") return "USAJOBS";
      return `The list at ${url.hostname}`;
    }
    const tenantHost = url.hostname.endsWith(".myworkdayjobs.com") || url.hostname.endsWith(".oraclecloud.com");
    const slug = tenantHost ? url.hostname.split(".")[0]
      : url.hostname === "boards-api.greenhouse.io" || url.hostname === "api.smartrecruiters.com"
        ? parts.at(-2) : parts.at(-1);
    return slug ? `${BOARD_NAMES.get(slug.toLowerCase()) ?? titleWords(slug)}'s board` : "The board";
  } catch {
    return list ? "The list" : "The board";
  }
}

export function quietBoardBatch(entries) {
  const examples = entries.slice(0, 3).map((entry) => entry.quietBoard).join(", ");
  const state = entries[0].kind === "All clear" ? "are returning postings again" : "have returned no postings";
  return { kind: entries[0].kind, name: ALERT_NAMES.sources,
    reason: `${entries.length} company boards ${state} (including ${examples})` };
}

const CONCLUSIONS = {
  failure: "run failed",
  cancelled: "run was cancelled",
  timed_out: "run timed out",
  action_required: "run needs approval in GitHub",
  startup_failure: "run failed to start (workflow file problem?)",
  stale: "run went stale in GitHub",
};
export function runOutcome(conclusion) {
  return CONCLUSIONS[conclusion] ?? "run ended with an unrecognised result";
}

/** Short, safe description of one of worker.js's own GitHub error messages. */
export function githubTrouble(message = "") {
  const http = /HTTP (\d{3})/.exec(message);
  if (http) return `GitHub API error, HTTP ${http[1]}`;
  if (/network|timeout/i.test(message)) return "GitHub didn't respond";
  if (/request limit|recheck limit/.test(message)) return message;
  if (/pagination/.test(message)) return "too many runs to read; history incomplete";
  if (/malformed|invalid JSON|unknown workflow state/i.test(message)) return "GitHub sent data we couldn't read";
  return "GitHub API error";
}

const PREFIX = { Alert: "🔴 Problem:", Reminder: "⏰ Still failing:", "All clear": "✅ Resolved:", Resolved: "✅ Resolved:" };

/**
 * Discord content for one outbox entry. Entries carry name/reason/link (and a
 * duration for reminders and recoveries); entries queued before this wording
 * existed only have `message` and keep a sensible legacy rendering.
 */
export function formatNotification(entry) {
  const prefix = PREFIX[entry.kind] ?? `${entry.kind}:`;
  const recovery = prefix === PREFIX["All clear"];
  let content;
  if (entry.name && entry.reason) {
    const parts = [`**${entry.name}**: ${entry.reason}`];
    if (entry.kind === "Reminder" && Number.isFinite(entry.durationMs)) parts.push(`for ${formatDuration(entry.durationMs)} so far`);
    if (recovery) {
      if (entry.historical) parts.push("a later run succeeded");
      else if (Number.isFinite(entry.durationMs)) parts.push(`cleared after ${formatDuration(entry.durationMs)}`);
    }
    if (entry.link) parts.push(entry.link);
    content = `${prefix} ${parts.join(" — ")}`;
  } else if (recovery) {
    const match = entry.message.match(/^(\*\*[^\n]+?\*\*): .*?( — https:\/\/github\.com\/[^\s]+)?$/);
    content = `${prefix} ${match ? `${match[1]} recovered${match[2] || ""}` : `${entry.message} recovered`}`;
  } else content = `${prefix} ${entry.message}`;
  return content.slice(0, MAX_CONTENT);
}
