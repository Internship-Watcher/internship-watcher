import { test } from "node:test";
import assert from "node:assert/strict";
import {
  alertErrorMessage, countRecentMatches, defaultChannel, describeSchedule, describeWhat, inQuietHours,
  parseAlertSettings, pausedNotice, perDayText, setChannelArgs,
} from "./alerts.ts";

const prefs = { roles: ["Software"], locations: [], terms: ["Summer 2027"], excludeRoles: ["Senior"], categories: [], keepUnknownTerms: true };

test("settings always list both channels, with the agreed defaults", () => {
  const parsed = parseAlertSettings({ discordLinked: true, channels: [], devices: [] })!;
  assert.deepEqual(parsed.channels.discord, defaultChannel("discord"));
  assert.deepEqual(
    [parsed.channels.phone.status, parsed.channels.phone.frequency, parsed.channels.phone.dailyHour, parsed.channels.phone.scope, parsed.channels.phone.quietStart, parsed.channels.phone.quietEnd],
    ["off", "daily", 9, "matches", 22, 8],
  );
  assert.equal(parseAlertSettings(null), null);
  assert.equal(parseAlertSettings({ channels: "x" }), null);
});

test("saving a channel sends every argument, with the browser's time zone", () => {
  const channel = { ...defaultChannel("discord"), frequency: "hourly" as const, scope: "top" as const };
  assert.equal(setChannelArgs("user-1", channel, null, "America/Chicago").p_enabled, null);
  assert.deepEqual(setChannelArgs("user-1", channel, true, "America/Chicago"), {
    p_user: "user-1", p_channel: "discord", p_enabled: true, p_frequency: "hourly", p_scope: "top", p_timezone: "America/Chicago",
    p_daily_hour: 9, p_quiet_start: 22, p_quiet_end: 8, p_consent_revision: 0,
  });
});

test("quiet hours can cross midnight, and equal hours mean none", () => {
  assert.equal(inQuietHours(23, 22, 8), true);
  assert.equal(inQuietHours(7, 22, 8), true);
  assert.equal(inQuietHours(8, 22, 8), false);
  assert.equal(inQuietHours(12, 9, 17), true);
  assert.equal(inQuietHours(9, 9, 9), false);
});

test("the card says plainly when and what it sends", () => {
  const channel = defaultChannel("phone");
  assert.equal(describeSchedule(channel), "At most one alert a day, around 9 AM. Nothing from 10 PM to 8 AM.");
  assert.equal(
    describeSchedule({ ...channel, frequency: "instant", quietStart: 0, quietEnd: 0 }),
    "An alert soon after new roles appear, with no quiet hours.",
  );
  assert.equal(
    describeSchedule({ ...channel, dailyHour: 23 }),
    "At most one alert a day. 11 PM is in your quiet hours, so it waits until 8 AM. Nothing from 10 PM to 8 AM.",
  );
  assert.equal(describeWhat(prefs, "matches", false, []), "New roles matching roles: Software; terms: Summer 2027. Never titles with: Senior.");
  assert.equal(
    describeWhat({ ...prefs, roles: [], terms: [], excludeRoles: [] }, "top", false, ["Acme", "Globex", "Initech", "Umbrella"]),
    "New roles at your companies (Acme, Globex, Initech and 1 more).",
  );
});

test("the estimate counts each role seen in the last 7 days once", () => {
  const now = Date.parse("2026-12-30T12:00:00Z");
  const job = (company: string, title: string, days: number) => ({
    company, title, location: "Remote", terms: [], category: null, first_seen: new Date(now - days * 86_400_000).toISOString(),
  });
  const jobs = [job("Acme", "Software Intern", 1), job("ACME ", "Software  Intern", 2), job("Globex", "Software Intern", 6), job("Acme", "Software Intern II", 8), job("Acme", "Designer", 1)];
  const match = (j: { title: string }) => j.title.includes("Software");
  assert.deepEqual(countRecentMatches(jobs, match, ["globex"], false, now), { matches: 2, top: 1 });
  assert.deepEqual(countRecentMatches(jobs, match, ["globex"], true, now), { matches: 1, top: 1 }, "For you limited to my companies");
  assert.deepEqual(countRecentMatches(jobs, match, [], true, now), { matches: 0, top: 0 }, "limited to an empty list sends nothing");
});

test("the estimate reads as a rough daily number", () => {
  assert.equal(perDayText(0), "Nothing matched in the last 7 days.");
  assert.equal(perDayText(3), "Fewer than 1 new role a day, based on the last 7 days.");
  assert.equal(perDayText(7), "About 1 new role a day, based on the last 7 days.");
  assert.equal(perDayText(80), "About 11 new roles a day, based on the last 7 days.");
});

test("every pause reason says why and how to fix it", () => {
  for (const reason of ["not_in_server", "dm_blocked", "unlinked", "account_changed", "no_devices", "user", "admin", "something_new"]) {
    const notice = pausedNotice(reason, null);
    assert.ok(notice.why && notice.fix, reason);
  }
  assert.match(pausedNotice("user", "2027-01-06T12:00:00Z").why, /January [567]/);
  assert.equal(pausedNotice("admin", null).canResume, false);
  assert.equal(pausedNotice("unlinked", null).canResume, false);
  assert.equal(pausedNotice("dm_blocked", null).canResume, true);
});

test("database error codes become plain sentences", () => {
  assert.match(alertErrorMessage({ message: "alert_discord_not_linked" }), /Connect Discord/);
  assert.match(alertErrorMessage({ message: "alert_no_devices" }), /Add a phone/);
  assert.match(alertErrorMessage({ message: "alert_device_limit" }), /5 phones/);
  assert.match(alertErrorMessage({ message: "alert_test_rate_limit" }), /3 tests an hour/);
  assert.match(alertErrorMessage({ message: "alert_test_unavailable" }), /once alerts are on/);
  assert.match(alertErrorMessage({ message: "alert_invalid_push_endpoint" }), /isn’t supported/);
  assert.match(alertErrorMessage({ message: "alert_device_conflict" }), /another account/);
  assert.equal(alertErrorMessage(new Error("boom")), "That didn’t work. Check your connection and try again.");
});

test("a new grad listing is absent from the Discord and phone estimate", () => {
  const now = Date.parse("2026-12-30T12:00:00Z");
  const job = { company: "Acme", title: "Engineer", location: "Remote", terms: [], category: null,
    first_seen: new Date(now - 1000).toISOString(), kind: "new_grad" as const };
  assert.deepEqual(countRecentMatches([job], () => true, ["Acme"], false, now), { matches: 0, top: 0 });
});
