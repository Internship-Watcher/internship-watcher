import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candidate, Profile, Preferences } from "./recommendation-types.ts";
import { DEFAULT_FILTERS } from "./feed.ts";
import { roleId } from "./feed-groups.ts";
import { selectFeed } from "./feed-selection.ts";
import { hasPreferences, rankRecommendations } from "./recommendations.ts";

const now = Date.UTC(2026, 11, 11, 12);

function preferences(overrides: Partial<Preferences> = {}): Preferences {
  return {
    roles: [], locations: [], terms: [], exclude_roles: [], categories: [],
    keep_unknown_terms: false, only_top_companies: false, ...overrides,
  };
}

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    preferences: preferences(), topCompanies: [], tracked: new Set(), saved: [],
    ...overrides,
  };
}

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  const id = overrides.id ?? "job-1";
  return {
    id, identity: `identity-${id}`, company: "Acme", title: "Software Intern",
    location: "Seattle, WA", url: `https://example.test/${id}`, terms: [],
    source: "careers", category: "SWE", last_seen: "2026-12-10T12:00:00Z", member_identities: [`identity-${id}`], first_seen: "2026-12-10T12:00:00Z",
    ...overrides,
  };
}

test("an older strong preference match outranks newer weak matches", () => {
  const profileWithPrefs = profile({
    preferences: preferences({ roles: ["backend"], terms: ["Summer 2027"] }),
  });
  const strong = candidate({
    id: "older-strong", title: "Backend Engineering Intern",
    first_seen: "2026-11-20T12:00:00Z", terms: ["Summer 2027"],
  });
  const newer = candidate({ id: "newer-weak", title: "Design Intern", first_seen: "2026-12-11T11:00:00Z", terms: ["Summer 2027"] });
  const ranked = rankRecommendations([newer, strong], profileWithPrefs, now);
  assert.deepEqual(ranked.map(row => row.job.id), ["older-strong", "newer-weak"]);
  assert.ok(ranked[0].reasons.length >= 1 && ranked[0].reasons.length <= 2);
});

test("cold start has no personalized recommendations; default top companies alone are not preferences", () => {
  const cold = profile({ topCompanies: ["Acme"] });
  assert.equal(hasPreferences(cold), false);
  assert.deepEqual(rankRecommendations([candidate()], cold, now), []);
});

test("a tracked member of a merged job does not take one of the ten shortlist spots", () => {
  const p = profile({ preferences: preferences({ roles: ["software"] }), tracked: new Set(["shortlink"]) });
  const merged = candidate({ id: "board", identity: "board", member_identities: ["board", "shortlink"] });
  const untracked = Array.from({ length: 10 }, (_, index) => candidate({ id: `untracked-${index}` }));
  assert.deepEqual(rankRecommendations([merged, ...untracked], p, now).map(({ job }) => job.id),
    untracked.map(job => job.id));
});

test("role matching respects word boundaries so ML does not match HTML", () => {
  const p = profile({ preferences: preferences({ roles: ["ML"] }) });
  const html = candidate({ id: "html", title: "HTML Frontend Intern" });
  const ml = candidate({ id: "ml", title: "ML Engineering Intern" });
  assert.deepEqual(rankRecommendations([html], p, now), []);
  assert.equal(rankRecommendations([html, ml], p, now)[0]?.job.id, "ml");
});

test("equal-score ties use stable ID order regardless of input order", () => {
  const p = profile({ preferences: preferences({ roles: ["software"], locations: ["Seattle"] }) });
  const jobs = [
    candidate({ id: "b", title: "Software Intern", first_seen: "2026-12-10T12:00:00Z" }),
    candidate({ id: "a", title: "Software Intern", first_seen: "2026-12-10T12:00:00Z" }),
  ];
  const forward = rankRecommendations(jobs, p, now);
  const reverse = rankRecommendations([...jobs].reverse(), p, now);
  assert.deepEqual(forward.map(({ job }) => job.id), ["a", "b"]);
  assert.deepEqual(reverse.map(({ job }) => job.id), ["a", "b"]);
  assert.deepEqual(forward, reverse);
});

test("tracked identities and exclusion keywords are omitted", () => {
  const tracked = candidate({ id: "tracked" });
  const excluded = candidate({ id: "excluded", title: "Senior Manager Intern" });
  const p = profile({
    preferences: preferences({ roles: ["intern"], exclude_roles: ["manager"] }),
    tracked: new Set([tracked.identity]),
  });
  assert.deepEqual(rankRecommendations([tracked, excluded], p, now), []);
});

test("only-top-company setting restricts matches to the profile's top companies", () => {
  const p = profile({
    preferences: preferences({ roles: ["software"], only_top_companies: true }),
    topCompanies: ["Acme"],
  });
  const other = candidate({ id: "other", company: "Other Corp" });
  assert.deepEqual(rankRecommendations([other], p, now), []);
  assert.equal(rankRecommendations([candidate()], p, now)[0]?.job.company, "Acme");
});

test("unknown-term preference controls candidates without extracted terms", () => {
  const known = candidate({ id: "known", title: "Software Intern", terms: ["Summer 2027"] });
  const unknown = candidate({ id: "unknown", title: "Software Intern", terms: [] });
  const placeholder = candidate({ id: "placeholder", title: "Software Intern", terms: ["N/A"] });
  const rejectUnknown = profile({ preferences: preferences({ roles: ["software"], terms: ["Summer 2027"], keep_unknown_terms: false }) });
  const keepUnknown = profile({ preferences: preferences({ roles: ["software"], terms: ["Summer 2027"], keep_unknown_terms: true }) });
  assert.deepEqual(rankRecommendations([unknown, placeholder], rejectUnknown, now), []);
  assert.equal(rankRecommendations([known], rejectUnknown, now)[0]?.job.id, "known");
  assert.deepEqual(rankRecommendations([unknown, placeholder], keepUnknown, now).map(({ job }) => job.id).sort(), ["placeholder", "unknown"]);
});

test("unknown-term allowance alone is not a positive match", () => {
  const p = profile({ preferences: preferences({ terms: ["Summer 2027"], keep_unknown_terms: true }) });
  assert.deepEqual(rankRecommendations([
    candidate({ id: "missing", terms: [] }),
    candidate({ id: "placeholder", terms: ["N/A"] }),
  ], p, now), []);
});

test("saved-only profiles can match the inferred category of saved roles", () => {
  const p = profile({ saved: [{ title: "Software Engineering Intern", category: null }] });
  const related = candidate({ id: "related", title: "Software Engineer Intern" });
  assert.equal(hasPreferences(p), true);
  assert.equal(rankRecommendations([related], p, now)[0]?.job.id, "related");
});

test("shortlist is capped at ten and deduplicates identity across sources", () => {
  const p = profile({ preferences: preferences({ roles: ["software"] }) });
  const candidates = Array.from({ length: 12 }, (_, index) => candidate({
    id: `job-${String(index).padStart(2, "0")}`,
    identity: index === 1 ? "identity-job-00" : `identity-job-${String(index).padStart(2, "0")}`,
    title: "Software Intern",
    first_seen: `2026-12-${String(11 - Math.floor(index / 2)).padStart(2, "0")}T12:00:00Z`,
  }));
  const result = rankRecommendations(candidates, p, now);
  assert.equal(result.length, 10);
  assert.equal(new Set(result.map(({ job }) => job.identity)).size, result.length);
});

test("default top-company lists do not make unrelated jobs eligible", () => {
  const p = profile({ topCompanies: ["Acme", "Other Corp"] });
  assert.equal(hasPreferences(p), false);
  assert.deepEqual(rankRecommendations([candidate({ company: "Other Corp" })], p, now), []);
});

test("one user's tracking and preferences do not affect another user's results", () => {
  const job = candidate({ id: "shared" });
  const first = profile({
    preferences: preferences({ roles: ["software"] }), tracked: new Set([job.identity]),
  });
  const second = profile({ preferences: preferences({ roles: ["software"] }) });
  assert.deepEqual(rankRecommendations([job], first, now), []);
  assert.equal(rankRecommendations([job], second, now)[0]?.job.id, "shared");
});


test("a conflicting season is excluded even when the role matches", () => {
  const p = profile({ preferences: preferences({ roles: ["software"], terms: ["Summer 2027"], keep_unknown_terms: true }) });
  assert.deepEqual(rankRecommendations([candidate({ terms: ["Fall 2027"] })], p, now), []);
});

test("dismissal hides all copies for one viewer and refills the shortlist until undo", () => {
  const jobs = Array.from({ length: 11 }, (_, i) => candidate({ id: `role-${i}` }));
  jobs.push({ ...jobs[0], id: "other-source" });
  const dismissed = new Set([jobs[0].identity]);
  const viewer = profile({ preferences: preferences({ roles: ["software"] }), dismissed });
  const results = rankRecommendations(jobs, viewer, now);
  assert.equal(results.length, 10);
  assert.ok(results.every(row => !dismissed.has(row.job.identity)));
  assert.equal(rankRecommendations([jobs[0]], { ...viewer, dismissed: new Set() }, now).length, 1);
  dismissed.clear();
  assert.equal(rankRecommendations([jobs[0]], viewer, now).length, 1);
  assert.equal(viewer.tracked.size, 0);
});

test("a merged Jobright opening respects a hide made through either copy", () => {
  const jobright = candidate({ identity: "jobright-copy", company: "Woven", title: "Internship Software" });
  const board = candidate({
    identity: "board-copy", company: "Woven by Toyota", title: "Software Intern",
    member_identities: ["board-copy", "jobright-copy"],
    member_role_labels: [{ company: jobright.company, title: jobright.title }],
  });
  const { jobs } = selectFeed([board], DEFAULT_FILTERS, { now, lastVisit: null, topCompanies: [] });
  const groups = new Map(jobs.map(group => [group.roleId, group]));
  const prefs = preferences({ roles: ["software"] });
  assert.equal(rankRecommendations([board], profile({ preferences: prefs }), now, groups).length, 1);
  for (const id of [jobright.identity, board.identity, roleId(jobright), roleId(board)]) {
    assert.deepEqual(rankRecommendations([board], profile({ preferences: prefs, dismissed: new Set([id]) }), now, groups), [], id);
  }
});

test("For You fills its shortlist with distinct roles and ranks repeats by the oldest opening", () => {
  const p = profile({ preferences: preferences({ roles: ["software"] }) });
  const repeats = Array.from({ length: 12 }, (_, i) => candidate({ id: `repeat-${i}`, identity: `repeat-${i}` }));
  const older = candidate({ id: "old", identity: "old", first_seen: "2026-01-01T00:00:00Z" });
  const other = candidate({ id: "other", identity: "other", company: "Other" });
  const candidates = [...repeats, older, other];
  const { jobs } = selectFeed(candidates, DEFAULT_FILTERS, { now, lastVisit: null, topCompanies: [] });
  const groups = new Map(jobs.map(group => [group.roleId, group]));
  const roles = rankRecommendations(candidates, p, now, groups);
  assert.deepEqual(roles.map(({ job }) => job.company), ["Other", "Acme"]);
});

test("a For You role opens only the openings that fit, plus ones already tracked", () => {
  const opening = (id: string, first_seen: string, terms: string[]) => candidate({ id, identity: id, first_seen, terms });
  const candidates = [
    opening("dismissed", "2026-12-10T00:00:00Z", ["Summer 2027"]),
    opening("fall", "2026-12-09T00:00:00Z", ["Fall 2027"]),
    opening("saved", "2026-12-08T00:00:00Z", ["Summer 2027"]),
    opening("summer", "2026-12-07T00:00:00Z", ["Summer 2027"]),
  ];
  const p = profile({
    preferences: preferences({ roles: ["software"], terms: ["Summer 2027"] }),
    dismissed: new Set(["dismissed"]), tracked: new Set(["saved"]),
  });
  const { jobs } = selectFeed(candidates, DEFAULT_FILTERS, { now, lastVisit: null, topCompanies: [] });
  const [role] = rankRecommendations(candidates, p, now, new Map(jobs.map(group => [group.roleId, group])));
  assert.equal(role.job.id, "summer");
  assert.deepEqual(role.openings?.map(({ id }) => id), ["saved", "summer"]);
});

test("a preferred state matches its abbreviation in a job's location", () => {
  const p = profile({ preferences: preferences({ locations: ["Texas"], only_top_companies: false }) });
  const picked = rankRecommendations([candidate({ id: "tx", location: "Austin, TX" }), candidate({ id: "wa", title: "Data Intern", location: "Seattle, WA" })], p, Date.parse("2026-12-20T00:00:00Z"));
  assert.deepEqual(picked.map(({ job, reasons }) => [job.id, reasons]), [["tx", ["Texas"]]]);
});

test("only-my-companies is ignored until the list has a company", () => {
  const prefs = preferences({ roles: ["software"], only_top_companies: true });
  const jobs = [candidate({ id: "one", title: "Software Intern" })];
  const at = Date.parse("2026-12-20T00:00:00Z");
  assert.equal(rankRecommendations(jobs, profile({ preferences: prefs, topCompanies: [] }), at).length, 1);
  assert.equal(rankRecommendations(jobs, profile({ preferences: prefs, topCompanies: ["Elsewhere"] }), at).length, 0);
});

test("New grad For you keeps role preferences, ignores seasons and excludes internships", () => {
  const grad = candidate({ id: "grad", kind: "new_grad", terms: ["Fall 2027"] });
  const gradOther = candidate({ id: "other", kind: "new_grad", title: "Graphic Designer", terms: ["Summer 2027"], category: null });
  const intern = candidate({ id: "intern", terms: ["Summer 2027"] });
  const p = profile({ preferences: preferences({ roles: ["software"], terms: ["Summer 2027"] }) });
  for (const [level, expected] of [["bs", "intern"], ["new", "grad"]] as const) {
    const { jobs } = selectFeed([grad, gradOther, intern], { ...DEFAULT_FILTERS, forYou: true, level },
      { now, topCompanies: [], lastVisit: null });
    const groups = new Map(jobs.map(group => [group.roleId, group]));
    const ranked = rankRecommendations(jobs.flatMap(group => group.openings), p, now, groups);
    assert.deepEqual(ranked.map(({ job }) => job.id), [expected]);
    if (level === "new") assert.deepEqual(ranked[0].reasons, ["Matches “software”"]);
  }
});
