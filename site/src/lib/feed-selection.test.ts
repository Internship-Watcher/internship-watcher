import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candidate } from "./recommendation-types.ts";
import { DEFAULT_FILTERS, feedHref, parseFilters, type FeedFilters } from "./feed.ts";
import { selectFeed } from "./feed-selection.ts";
import { pageWatchHits } from "./watch-poll.ts";

const now = Date.UTC(2026, 11, 11, 12);
const lastVisit = now - 2 * 24 * 60 * 60 * 1000;

function job(overrides: Partial<Candidate> = {}): Candidate {
  const id = overrides.id ?? "job-1";
  return {
    id,
    identity: `identity-${id}`,
    company: "Acme",
    title: "Software Engineering Intern",
    location: "Seattle, WA",
    url: `https://example.test/${id}`,
    terms: ["Summer 2027"],
    source: "careers",
    category: "SWE",
    last_seen: "2026-12-10T12:00:00.000Z", member_identities: ["identity"],
    first_seen: "2026-12-10T12:00:00.000Z",
    ...overrides,
  };
}

function filters(overrides: Partial<FeedFilters> = {}): FeedFilters {
  return { ...DEFAULT_FILTERS, ...overrides };
}

const ctx = (overrides: Record<string, unknown> = {}) => ({
  now,
  lastVisit,
  topCompanies: ["Acme", "Northstar"],
  listings: {},
  closed: [],
  ...overrides,
});

test("search matches across candidate text and preserves input order", () => {
  const jobs = [
    job({ id: "first", company: "Northstar" }),
    job({ id: "second", company: "Other", title: "Data Analyst Intern" }),
    job({ id: "third", location: "Remote, Austin, TX" }),
  ];
  const result = selectFeed(jobs, filters({ q: "northstar" }), ctx());
  assert.deepEqual(result.jobs.map(({ id }) => id), ["first"]);
});

test("category filters select matching categories and counts cover both levels", () => {
  const jobs = [
    job({ id: "bs-swe" }),
    job({ id: "bs-data", title: "Data Analyst Intern", category: "Data" }),
    job({ id: "grad-swe", title: "PhD Software Research Intern", category: "SWE" }),
  ];
  const result = selectFeed(jobs, filters({ cats: ["Data"] }), ctx());
  assert.deepEqual(result.jobs.map(({ id }) => id), ["bs-data"]);
  assert.deepEqual(result.counts, { bs: 1, grad: 0, newSince: 1 });
});

test("pay and sponsorship filters combine with AND semantics", () => {
  const jobs = [job({ id: "both" }), job({ id: "pay-only" }), job({ id: "sponsor-only" })];
  const result = selectFeed(jobs, filters({ pay: true, sponsor: "welcome" }), ctx({ listings: {
    both: { pay: "$35/hour", sponsorship: "welcome" },
    "pay-only": { pay: "$30/hour" },
    "sponsor-only": { sponsorship: "welcome" },
  } }));
  assert.deepEqual(result.jobs.map(({ id }) => id), ["both"]);
});

test("closed jobs are excluded from selected jobs, counts, company counts and digest", () => {
  const jobs = [
    job({ id: "closed", company: "Acme" }),
    job({ id: "open", company: "Acme", first_seen: "2026-12-11T11:00:00Z" }),
  ];
  const result = selectFeed(jobs, filters(), ctx({ closed: ["closed"] }));
  assert.deepEqual(result.jobs.map(({ id }) => id), ["open"]);
  assert.deepEqual(result.counts, { bs: 1, grad: 0, newSince: 1 });
  assert.equal(result.companyCounts.get("acme"), 1);
  assert.deepEqual(result.digest, { total: 1, companies: [{ name: "Acme", count: 1 }] });
});

test("level, term and search boundaries select only exact seasonal and degree matches", () => {
  const jobs = [
    job({ id: "summer-bs", terms: ["Summer 2027"] }),
    job({ id: "fall-bs", terms: ["Fall 2027"] }),
    job({ id: "summer-grad", title: "PhD Software Engineering Intern", terms: ["Summer 2027"] }),
    job({ id: "summer-substring", terms: ["Late Summer 2027"] }),
  ];
  const result = selectFeed(jobs, filters({ level: "grad", term: "Summer 2027" }), ctx());
  assert.deepEqual(result.jobs.map(({ id }) => id), ["summer-grad"]);
  assert.deepEqual(result.counts, { bs: 1, grad: 1, newSince: 1 });
});

test("company counts use the selected degree level before user filters", () => {
  const jobs = [
    job({ id: "visible", company: "Acme" }),
    job({ id: "hidden-by-search", company: "Acme", title: "Data Analyst Intern", category: "Data" }),
    job({ id: "other-company", company: "Northstar" }),
    job({ id: "graduate", company: "Acme", title: "PhD Software Intern" }),
  ];
  const result = selectFeed(jobs, filters({ q: "visible" }), ctx());
  assert.deepEqual(result.jobs.map(({ id }) => id), []);
  assert.equal(result.companyCounts.get("acme"), 2);
  assert.equal(result.companyCounts.get("northstar"), 1);
  assert.equal(result.companyCounts.has("graduate"), false);
});

test("digest uses lastVisit, or the last 24 hours when there is no visit time", () => {
  const jobs = [
    job({ id: "old", company: "Acme", first_seen: "2026-12-08T11:59:59Z" }),
    job({ id: "fresh", company: "Acme", title: "Data Analyst Intern", first_seen: "2026-12-09T12:00:01Z" }),
    job({ id: "fresh-northstar", company: "Northstar", first_seen: "2026-12-11T10:00:00Z" }),
    job({ id: "not-followed", company: "Other", first_seen: "2026-12-11T11:00:00Z" }),
  ];
  const sinceVisit = selectFeed(jobs, filters(), ctx()).digest;
  assert.deepEqual(sinceVisit, { total: 2, companies: [{ name: "Acme", count: 1 }, { name: "Northstar", count: 1 }] });
  const noVisit = selectFeed(jobs, filters(), ctx({ lastVisit: null })).digest;
  assert.deepEqual(noVisit, { total: 1, companies: [{ name: "Northstar", count: 1 }] });
});

test("selections do not mutate inputs or leak state between calls", () => {
  const jobs = [job({ id: "one" }), job({ id: "two", title: "Data Analyst Intern", category: "Data" })];
  const original = structuredClone(jobs);
  const first = selectFeed(jobs, filters({ q: "software" }), ctx());
  const second = selectFeed(jobs, filters({ cats: ["Data"] }), ctx());
  assert.deepEqual(jobs, original);
  assert.deepEqual(first.jobs.map(({ id }) => id), ["one"]);
  assert.deepEqual(second.jobs.map(({ id }) => id), ["two"]);
  assert.notEqual(first.companyCounts, second.companyCounts);
});

test("feed URL serialization round-trips filter state", () => {
  const initial = filters({
    forYou: true, pay: true, sponsor: "welcome", q: "ML internship",
    level: "grad", cats: ["Data", "SWE"], posted: "7d", term: "Fall 2027",
    loc: "Austin, TX", remote: true, top: true, company: "O'Reilly",
  });
  const href = feedHref(initial);
  const params = Object.fromEntries(new URLSearchParams(href.slice(href.indexOf("?") + 1)));
  assert.deepEqual(parseFilters(params), { ...initial, cats: ["SWE", "Data"] });
  assert.equal(feedHref(parseFilters(params)), href);
});

function runSearch(q: string, rows: { title: string; company?: string; location?: string }[]) {
  return selectFeed(rows.map((row, i) => job({ ...row, id: String(i) })), filters({ q }), ctx()).jobs.map(row => row.title);
}

test('PM matches standalone PM, Product Manager, and Product Management, not development', () => {
  const rows = [
    { title: 'PM' },
    { title: 'Product Manager' },
    { title: 'Product Management Intern' },
    { title: 'Product Development Intern' },
  ];
  assert.deepEqual(runSearch('PM', rows), [
    'PM',
    'Product Manager',
    'Product Management Intern',
  ]);
});

test('ML matches AI/ML and machine learning, not ASML or HTML', () => {
  const rows = [
    { title: 'AI/ML Engineer' },
    { title: 'Machine Learning Intern' },
    { title: 'ASML Systems Intern' },
    { title: 'HTML Developer' },
  ];
  assert.deepEqual(runSearch('ML', rows), [
    'AI/ML Engineer',
    'Machine Learning Intern',
  ]);
});

test('AI matches Artificial Intelligence and machine learning, not supply chain', () => {
  const rows = [
    { title: 'Artificial Intelligence Intern' },
    { title: 'Machine Learning Engineer' },
    { title: 'Supply Chain Analyst' },
  ];
  assert.deepEqual(runSearch('AI', rows), [
    'Artificial Intelligence Intern',
    'Machine Learning Engineer',
  ]);
});

test('SWE matches software or standalone SWE', () => {
  const rows = [
    { title: 'Software Engineer' },
    { title: 'SWE Intern' },
    { title: 'Answer Operations' },
    { title: 'Hardware Engineer' },
  ];
  assert.deepEqual(runSearch('SWE', rows), [
    'Software Engineer',
    'SWE Intern',
  ]);
});

test("company names, cities and season constraints respect acronym boundaries", () => {
  const rows = [{ title: "Engineer", company: "ASML", location: "Chennai" },
    { title: "AI/ML Intern", location: "New York, NY" }, { title: "ML Engineer", location: "San Francisco, CA" }];
  assert.deepEqual(runSearch("ml NYC summer 2027", rows), ["AI/ML Intern"]);
  assert.deepEqual(runSearch("ml SF", rows), ["ML Engineer"]);
  assert.deepEqual(runSearch("AI", rows), ["AI/ML Intern"]);
  assert.deepEqual(runSearch("ASML", rows), ["Engineer"]);
  assert.deepEqual(runSearch("ML fall 2027", rows), []);
});

test("NYC excludes state-only and upstate locations", () => {
  assert.deepEqual(runSearch("nyc", [{ title: "City", location: "New York, New York" },
    { title: "State", location: "New York" }, { title: "Upstate", location: "Buffalo, New York" }]), ["City"]);
});

test("state names match whole state suffixes only", () => {
  const rows = [
    { title: "SF", location: "San Francisco, CA" },
    { title: "Toronto", location: "Toronto, Canada" },
    { title: "Austin", location: "Austin,TX" },
    { title: "Raleigh", location: "Raleigh, NC" },
    { title: "Buffalo", location: "Buffalo, NY" },
  ];
  assert.deepEqual(runSearch("california", rows), ["SF"]);
  assert.deepEqual(runSearch("texas", rows), ["Austin"]);
  assert.deepEqual(runSearch("North Carolina", rows), ["Raleigh"]);
  assert.deepEqual(runSearch("new york", rows), ["Buffalo"]);
  assert.deepEqual(runSearch("New York City", rows), []);
  assert.deepEqual(runSearch("tx", [{ title: "Full", location: "Austin, Texas" }]), []);
});

test("default window includes active older jobs but posted filters and digest use first seen", () => {
  const old = job({ first_seen: new Date(now - 46 * 86_400_000).toISOString(), last_seen: new Date(now).toISOString() });
  const all = selectFeed([old], filters(), ctx());
  assert.equal(all.jobs.length, 1);
  assert.equal(all.counts.newSince, 0);
  assert.equal(all.digest.total, 0);
  assert.equal(selectFeed([old], filters({ posted: "7d" }), ctx()).jobs.length, 0);
});

test("groups matching openings before dating and counting roles", () => {
  const old = job({ id: "old", location: "Boston, MA", first_seen: "2026-12-08T11:00:00Z" });
  const repeat = job({ id: "repeat", company: "ACME", title: "Software-Engineering  Intern!" });
  const fall = job({ id: "fall", title: "Software Engineering Intern (Fall 2027)" });
  const result = selectFeed([repeat, fall, old], filters(), ctx());
  assert.deepEqual(result.jobs.map(group => group.openings.map(opening => opening.id)), [["fall"], ["repeat", "old"]]);
  assert.equal(result.jobs[1].first_seen, old.first_seen);
  assert.deepEqual(result.counts, { bs: 2, grad: 0, newSince: 1 });
  assert.equal(result.companyCounts.get("acme"), 2);
  assert.equal(result.digest.total, 1);
});

test("a company's other names share its roles, counts, filter and top-company status", () => {
  const jobs = [job({ id: "a", company: "Palantir Technologies" }), job({ id: "b", company: "Palantir" }),
    job({ id: "c", company: "Palantir", title: "Data Intern" })];
  const context = ctx({ topCompanies: ["Palantir"] });
  assert.deepEqual(selectFeed(jobs, filters({ top: true }), context).jobs.map(group => group.openings.length).sort(), [1, 2]);
  assert.equal(selectFeed(jobs, filters({ company: "Palantir Technologies" }), context).counts.bs, 2);
  assert.deepEqual([...selectFeed(jobs, filters(), context).companyCounts.values()], [2]);
});

test("spelling variants of one title are one role, and real differences are not", () => {
  const titles = ["Software Engineer Intern", "Software Engineering Intern", "Jr. Software Engineer Intern", "Junior Software Engineering Intern",
    "Sr. Data Intern", "Senior Data Intern", "Software Engineer Intern, Payments"];
  const { jobs } = selectFeed(titles.map((title, i) => job({ id: `job-${i}`, title })), filters(), ctx());
  assert.deepEqual(jobs.map(group => group.openings.length).sort(), [1, 2, 2, 2]);
});

test("location and closure filter individual openings, and repeats do not match a recent posted window", () => {
  const old = job({ id: "old", location: "Boston, MA", first_seen: "2026-12-08T11:00:00Z" });
  const repeat = job({ id: "repeat" });
  assert.equal(selectFeed([repeat, old], filters({ posted: "24h" }), ctx()).jobs.length, 0);
  const seattle = selectFeed([repeat, old], filters({ loc: "Seattle" }), ctx());
  assert.deepEqual(seattle.jobs[0].openings.map(opening => opening.id), ["repeat"]);
  const open = selectFeed([repeat, old], filters(), ctx({ closed: ["old"] }));
  assert.equal(open.jobs[0].first_seen, repeat.first_seen);
  assert.equal(open.jobs[0].roleId, seattle.jobs[0].roleId);
});

test("search watch sees one hit per role and ignores a repeat of a role older than its boundary", () => {
  const old = job({ id: "old", first_seen: "2026-12-08T11:00:00Z" });
  const repeat = job({ id: "repeat" });
  const fresh = job({ id: "fresh", title: "Data Intern" });
  const another = job({ id: "another", title: "Data Intern!" });
  const { jobs } = selectFeed([repeat, fresh, another, old], filters(), ctx());
  const hits = jobs.map(group => ({
    id: group.roleId, title: group.title, company: group.company, firstSeen: group.first_seen,
  }));
  assert.deepEqual(pageWatchHits(hits, lastVisit, null).hits.map(hit => hit.title.replace(/!$/, "")), ["Data Intern"]);
});

test("the location filter reads state names and abbreviations alike", () => {
  const jobs = [job({ id: "tx", location: "Austin, TX" }), job({ id: "texas", title: "Data Intern", location: "Dallas, Texas" }), job({ id: "il", title: "ML Intern", location: "Chicago, IL" })];
  const ids = (loc: string) => selectFeed(jobs, filters({ loc }), ctx()).jobs.map(({ id }) => id).sort();
  assert.deepEqual(ids("Texas"), ["texas", "tx"]);
  assert.deepEqual(ids("tx"), ["texas", "tx"]);
  assert.deepEqual(ids("ca"), []);
  assert.deepEqual(ids("chic"), ["il"]);
});

test("a term filter keeps roles with no listed term unless asked not to", () => {
  const jobs = [job({ id: "summer" }), job({ id: "fall", title: "Data Intern", terms: ["Fall 2027"] }),
    job({ id: "none", title: "ML Intern", terms: [] }), job({ id: "na", title: "QA Intern", terms: ["N/A"] })];
  const ids = (patch: Partial<FeedFilters>) => selectFeed(jobs, filters(patch), ctx()).jobs.map(({ id }) => id).sort();
  assert.deepEqual(ids({ term: "Summer 2027" }), ["na", "none", "summer"]);
  assert.deepEqual(ids({ term: "Summer 2027", listedTerm: true }), ["summer"]);
  assert.deepEqual(ids({ q: "summer 2027" }), ["summer"], "a typed season stays exact");
});

test("a role open to both degree levels shows and counts under both", () => {
  const jobs = [job({ id: "both", title: "Quant Research Intern (BS/MS)" }), job({ id: "ms", title: "Graduate Data Intern" })];
  const bs = selectFeed(jobs, filters(), ctx()), grad = selectFeed(jobs, filters({ level: "grad" }), ctx());
  assert.deepEqual(bs.jobs.map(({ id }) => id), ["both"]);
  assert.deepEqual(grad.jobs.map(({ id }) => id).sort(), ["both", "ms"]);
  for (const { counts } of [bs, grad]) assert.deepEqual([counts.bs, counts.grad], [1, 2]);
});

test("the New grad tab stays empty while the other tabs keep their counts", () => {
  const jobs = [job({ id: "bs" }), job({ id: "ms", title: "Graduate Data Intern" }), job({ id: "both", title: "Quant Research Intern (BS/MS)" })];
  const result = selectFeed(jobs, filters({ level: "new" }), ctx());
  assert.deepEqual(result.jobs, []);
  assert.deepEqual([result.counts.bs, result.counts.grad], [2, 2]);
  assert.equal(result.digest.total, 0);
});

test("copies of a role spelled with different apostrophes agree on their level", () => {
  const jobs = [job({ id: "new", title: "Research Intern (Bachelor's/Master's)" }),
    job({ id: "old", title: "Research Intern (Bachelor\u2019s/Master\u2019s)", first_seen: "2026-12-01T00:00:00Z" })];
  for (const level of ["bs", "grad", "new"] as const) {
    const { counts, jobs: shown } = selectFeed(jobs, filters({ level }), ctx());
    assert.deepEqual([counts.bs, counts.grad], [1, 1], level);
    assert.equal(shown.length, level === "new" ? 0 : 1, level);
  }
});
