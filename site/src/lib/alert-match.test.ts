import { strict as assert } from "node:assert";
import { test } from "node:test";
import { alertFilterProblem, isAlertMatch, type AlertJob, type AlertPrefs } from "./alert-match.ts";

const job: AlertJob = {
  title: "Software Engineer Intern", category: "SWE", location: "Austin, TX", terms: ["Summer 2027"],
};
const prefs: AlertPrefs = {
  roles: ["engineer"], excludeRoles: [], categories: [], locations: ["Texas"],
  terms: ["summer 2027"], keepUnknownTerms: false,
};

test("requires all configured dimensions, with roles and categories as alternatives", () => {
  assert.equal(isAlertMatch(job, prefs), true);
  assert.equal(isAlertMatch(job, { ...prefs, roles: ["analyst"], categories: ["swe"] }), true);
  assert.equal(isAlertMatch(job, { ...prefs, roles: ["engineering"] }), false);
  assert.equal(isAlertMatch(job, { ...prefs, excludeRoles: [" SOFTWARE   engineer "] }), false);
  assert.equal(isAlertMatch({ ...job, location: "Portland, OR" }, prefs), false);
  assert.equal(isAlertMatch({ ...job, location: null }, prefs), false);
  assert.equal(isAlertMatch({ ...job, location: "Unknown" }, { ...prefs, locations: ["Unknown"] }), false);
});

test("uses the recommendation term policy for listed and unknown terms", () => {
  assert.equal(isAlertMatch({ ...job, terms: [" Fall 2027 ", "N/A"] }, { ...prefs, keepUnknownTerms: true }), false);
  assert.equal(isAlertMatch({ ...job, terms: ["Not listed", "TBD"] }, prefs), false);
  assert.equal(isAlertMatch({ ...job, terms: ["Not listed", "TBD"] }, { ...prefs, keepUnknownTerms: true }), true);
});

test("unreadable preference entries never throw or widen what a person gets", () => {
  const broken = [null] as unknown as string[];
  for (const field of ["roles", "categories", "locations", "terms"] as const) {
    assert.equal(isAlertMatch(job, { ...prefs, [field]: broken }), false, field);
    assert.equal(isAlertMatch({ ...job, top: true }, { ...prefs, [field]: broken }), false, field);
    assert.equal(isAlertMatch(job, { ...prefs, [field]: [...broken, ...(prefs[field] ?? [])] }), field !== "categories", field);
  }
  assert.equal(isAlertMatch(job, { ...prefs, excludeRoles: [null, "engineer"] as unknown as string[] }), false);
  assert.equal(isAlertMatch({ ...job, terms: broken }, { ...prefs, keepUnknownTerms: true }), true);
});

test("an empty positive filter set needs top companies, and exclusions still apply", () => {
  const empty = { ...prefs, roles: [" "], locations: [], terms: [], categories: [] };
  assert.equal(alertFilterProblem(empty, "matches", false), "no_filters");
  assert.equal(alertFilterProblem(empty, "top", false), null);
  assert.equal(alertFilterProblem(empty, "matches", true), null);
  assert.equal(isAlertMatch(job, empty), false);
  assert.equal(isAlertMatch({ ...job, top: true }, empty), true);
  assert.equal(isAlertMatch({ ...job, top: true }, { ...empty, excludeRoles: ["intern"] }), false);
});

test("roles only for graduate students never match, as on the site", () => {
  const matches = (candidate: AlertJob) => isAlertMatch(candidate, { ...prefs, roles: ["software"], locations: [], terms: [] });
  const base = { ...job, title: "Software Engineering Intern" };
  assert.equal(matches(base), true);
  assert.equal(matches({ ...base, title: "Software Engineering Intern (BS/MS)" }), true);
  assert.equal(matches({ ...base, title: "Software Engineering Intern (Master's)" }), false);
  assert.equal(matches({ ...base, title: "PhD Software Engineering Intern", top: true }), false);
});
