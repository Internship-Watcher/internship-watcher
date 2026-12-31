// Pure logic for the alert settings: shapes, plain-language descriptions and the preview count.
import type { AlertJob, AlertPrefs } from "./alert-match.ts";
import { jobKind } from "./job-kind.ts";
import { companyKey } from "./listing-text.ts";

export type AlertChannel = "discord" | "phone";
export type AlertFrequency = "instant" | "hourly" | "daily";
export type AlertScope = "matches" | "top";

export type ChannelSettings = {
  channel: AlertChannel;
  status: "off" | "pending" | "active" | "paused";
  consentRevision: number;
  pausedReason: string | null;
  pausedUntil: string | null;
  frequency: AlertFrequency;
  scope: AlertScope;
  timezone: string;
  dailyHour: number;
  quietStart: number;
  quietEnd: number;
};

export type AlertDevice = { id: string; label: string; createdAt: string; endpointHash: string };

export type AlertSettings = {
  discordLinked: boolean;
  channels: Record<AlertChannel, ChannelSettings>;
  devices: AlertDevice[];
};

export function defaultChannel(channel: AlertChannel): ChannelSettings {
  return {
    channel, status: "off", consentRevision: 0, pausedReason: null, pausedUntil: null, frequency: "daily", scope: "matches",
    timezone: "UTC", dailyHour: 9, quietStart: 22, quietEnd: 8,
  };
}

/** Reads what get_alert_settings and set_alert_channel return; null when it isn't that shape. */
export function parseAlertSettings(data: unknown): AlertSettings | null {
  const value = data as { discordLinked?: unknown; channels?: unknown; devices?: unknown } | null;
  if (!value || !Array.isArray(value.channels) || !Array.isArray(value.devices)) return null;
  const rows = value.channels as ChannelSettings[];
  const read = (channel: AlertChannel) => ({ ...defaultChannel(channel), ...rows.find(row => row?.channel === channel) });
  return {
    discordLinked: value.discordLinked === true,
    channels: { discord: read("discord"), phone: read("phone") },
    devices: value.devices as AlertDevice[],
  };
}

/** `enabled` is null for a schedule edit, which never turns a channel on or off. */
export function setChannelArgs(userId: string, settings: ChannelSettings, enabled: boolean | null, timezone: string) {
  return {
    p_user: userId, p_channel: settings.channel, p_enabled: enabled, p_frequency: settings.frequency, p_scope: settings.scope,
    ...(enabled === true ? { p_consent_revision: settings.consentRevision } : {}),
    p_timezone: timezone, p_daily_hour: settings.dailyHour, p_quiet_start: settings.quietStart, p_quiet_end: settings.quietEnd,
  };
}

export function hourLabel(hour: number) {
  return `${hour % 12 || 12} ${hour < 12 ? "AM" : "PM"}`;
}

export function inQuietHours(hour: number, start: number, end: number) {
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

export function describeSchedule({ frequency, dailyHour, quietStart, quietEnd }: ChannelSettings) {
  const quiet = quietStart !== quietEnd;
  const nothing = quiet ? ` Nothing from ${hourLabel(quietStart)} to ${hourLabel(quietEnd)}.` : "";
  if (frequency === "daily") {
    if (inQuietHours(dailyHour, quietStart, quietEnd)) {
      return `At most one alert a day. ${hourLabel(dailyHour)} is in your quiet hours, so it waits until ${hourLabel(quietEnd)}.${nothing}`;
    }
    return `At most one alert a day, around ${hourLabel(dailyHour)}.${nothing}`;
  }
  const often = frequency === "hourly" ? "At most one alert an hour" : "An alert soon after new roles appear";
  return quiet ? `${often}.${nothing}` : `${often}, with no quiet hours.`;
}

function companyList(companies: readonly string[]) {
  const shown = companies.slice(0, 3).join(", ");
  return companies.length > 3 ? `${shown} and ${companies.length - 3} more` : shown;
}

export function describeWhat(prefs: AlertPrefs, scope: AlertScope, onlyTopCompanies: boolean, companies: readonly string[]) {
  const parts = ([["roles", prefs.roles], ["categories", prefs.categories], ["locations", prefs.locations], ["terms", prefs.terms]] as const)
    .filter(([, values]) => values?.length)
    .map(([name, values]) => `${name}: ${values!.join(", ")}`);
  const top = (scope === "top" || onlyTopCompanies) && companies.length > 0;
  const at = top ? ` at your companies (${companyList(companies)})` : "";
  const matching = parts.length ? ` matching ${parts.join("; ")}` : "";
  const never = prefs.excludeRoles?.length ? ` Never titles with: ${prefs.excludeRoles.join(", ")}.` : "";
  return `New roles${at}${matching}.${never}`;
}

type RecentJob = Omit<AlertJob, "top"> & { company: string; first_seen: string; kind?: string };
const WEEK_MS = 7 * 86_400_000;
const loose = (value: string | null | undefined) => (value ?? "").toLowerCase().replace(/\s+/g, " ").trim();

/** Roles first seen in the last 7 days that would be sent, for both choices of "which jobs". */
export function countRecentMatches<J extends RecentJob>(
  jobs: readonly J[], isMatch: (job: J & { top: boolean }) => boolean, companies: readonly string[], onlyTopCompanies: boolean, now: number,
) {
  const top = new Set(companies.map(companyKey).filter(Boolean));
  const matches = new Set<string>(), atTop = new Set<string>();
  for (const job of jobs) {
    if (jobKind(job) === "new_grad" || !(Date.parse(job.first_seen) >= now - WEEK_MS)) continue;
    const isTop = top.has(companyKey(job.company));
    const key = [companyKey(job.company), loose(job.title), loose(job.location)].join("|");
    // As the sender does it: limited to companies means those only, even when the list is empty.
    if ((isTop || !onlyTopCompanies) && isMatch({ ...job, top: isTop && onlyTopCompanies })) matches.add(key);
    if (isTop && isMatch({ ...job, top: true })) atTop.add(key);
  }
  return { matches: matches.size, top: atTop.size };
}

export function perDayText(inSevenDays: number) {
  if (!inSevenDays) return "Nothing matched in the last 7 days.";
  const perDay = inSevenDays / 7;
  if (perDay < 1) return "Fewer than 1 new role a day, based on the last 7 days.";
  const rounded = Math.round(perDay);
  return `About ${rounded} new ${rounded === 1 ? "role" : "roles"} a day, based on the last 7 days.`;
}

/** Opens in #general and never expires. Discord only delivers our messages to members. */
export const DISCORD_INVITE = "https://discord.gg/cTKZeQ34gA";

export function pausedNotice(reason: string | null, pausedUntil: string | null): { why: string; fix: string; canResume: boolean } {
  switch (reason) {
    case "not_in_server":
      return { why: "Paused: you aren’t in the INTRN Discord server.", fix: "Join the server, then turn alerts on again.", canResume: true };
    case "dm_blocked":
      return { why: "Paused: Discord wouldn’t let us message you.", fix: "In Discord, allow direct messages from members of the INTRN server, then turn alerts on again.", canResume: true };
    case "unlinked":
      return { why: "Paused: Discord was disconnected.", fix: "Connect Discord again above, then turn alerts on.", canResume: false };
    case "account_changed":
      return { why: "Paused: a different Discord account is connected now.", fix: "Turn alerts on again to use the new account.", canResume: true };
    case "no_devices":
      return { why: "Paused: no phone is saved.", fix: "Open Settings on your phone and add it there.", canResume: false };
    case "user": {
      const until = pausedUntil ? new Date(pausedUntil) : null;
      const day = until && !Number.isNaN(until.getTime()) ? until.toLocaleDateString("en-US", { month: "long", day: "numeric" }) : null;
      return {
        why: day ? `You paused alerts until ${day}.` : "You paused alerts.",
        fix: "They restart without sending what you missed, or you can turn them on now.", canResume: true,
      };
    }
    case "admin":
      return { why: "Paused by the people who run the site.", fix: "Report a problem from the footer if you think this is a mistake.", canResume: false };
    default:
      return { why: "Alerts are paused.", fix: "Turn them on again.", canResume: true };
  }
}

const ERRORS: [RegExp, string][] = [
  [/alert_consent_changed/i, "Your alerts changed. Check your settings and try again."],
  [/alert_device_changed/i, "That phone changed. Check the saved phones and try again."],
  [/discord.*link|link.*discord/i, "Connect Discord first, then turn this on."],
  [/too.many.devices|device.limit/i, "You already have 5 phones saved. Remove one first."],
  [/no.devices?|device.required/i, "Add a phone first, then turn this on."],
  [/test.(limit|rate)|too.many.tests|rate.limit/i, "That’s the limit of 3 tests an hour. Try again later."],
  [/host|endpoint/i, "This browser’s alert service isn’t supported."],
  [/device.conflict/i, "This browser’s alerts belong to another account. Try again."],
  [/test.unavailable/i, "A test can only be sent once alerts are on and set up."],
];

/** Turns a database error code into something a person can act on. */
export function alertErrorMessage(error: unknown) {
  const message = (error as { message?: unknown } | null)?.message;
  const found = typeof message === "string" ? ERRORS.find(([pattern]) => pattern.test(message)) : undefined;
  return found?.[1] ?? "That didn’t work. Check your connection and try again.";
}
