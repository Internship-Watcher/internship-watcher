import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_FILTERS, parseFilters } from "./feed.ts";
import { selectFeed } from "./feed-selection.ts";
import { feedAlternatives } from "./feed-alternatives.ts";
import type { Candidate } from "./recommendation-types.ts";

const now = Date.UTC(2026, 11, 12);
const context = { now, topCompanies: ["Acme"], lastVisit: null, closed: ["closed"] };
const filters = { ...DEFAULT_FILTERS, top: true, posted: "1h" as const, q: "swe", remote: true };
function job(id: string, hours: number, patch: Partial<Candidate> = {}): Candidate {
  return { id, identity: id, title: "Software Intern", company: "Acme", terms: [], category: "SWE",
    url: "https://example.test/", location: "Remote", source: "test",
    last_seen: new Date(now - hours * 3600000).toISOString(), member_identities: [id],
    first_seen: new Date(now - hours * 3600000).toISOString(), ...patch };
}

test("empty search offers the shortest useful window and other degree without losing filters", () => {
  const jobs = [job("grad", 0, { title: "Software Intern PhD" }), job("closed", 2),
    job("unlisted", 3, { company: "Other" }), job("local", 4, { location: "Boston" }),
    job("first", 25), job("boundary", 72, { title: "Backend Software Intern" }),
    job("older", 73, { title: "Frontend Software Intern" })];
  const { counts } = selectFeed(jobs, filters, context);
  const choices = feedAlternatives(counts, jobs, filters, context);
  assert.deepEqual(choices.map(c => c.count), [2, 1]);
  for (const { href, count } of choices) {
    const next = parseFilters(Object.fromEntries(new URL(href, "https://example.test").searchParams));
    assert.deepEqual(next, count === 2 ? { ...filters, posted: "3d" } : { ...filters, level: "grad" });
    assert.equal(selectFeed(jobs, next, context).jobs.length, count);
  }
});

test("empty searches do not suggest filters with zero matches", () => {
  const jobs = [job("closed", 4), job("expired", 46 * 24)];
  const { counts } = selectFeed(jobs, filters, context);
  assert.deepEqual(feedAlternatives(counts, jobs, filters, context), []);
});
