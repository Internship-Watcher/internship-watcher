import test from "node:test";
import assert from "node:assert/strict";
import { cleanListing, companyKey, titleSeasons } from "./listing-text.ts";

test("reads the seasons a title states", () => {
  for (const [title, seasons] of [
    ["Software Intern - Summer 2027", ["Summer 2027"]], ["2027 Summer Intern, SoC", ["Summer 2027"]],
    ["Summer Engineering Internship 2027", ["Summer 2027"]], ["Intern (Winter/Spring 2027)", ["Winter 2027", "Spring 2027"]],
    ["Autumn 2027 Co-op", ["Fall 2027"]], ["Intern (Fall 2026/Winter 2027)", ["Fall 2026", "Winter 2027"]],
    ["2026 Conversion: 2027 Return Summer Intern", []], ["2027-2028 Yearlong Intern", []], ["Summer Intern", []], ["Intern 2027", []],
  ] as const) assert.deepEqual(titleSeasons(title), seasons, title);
});

test("drops page junk from titles and keeps the source's own terms", () => {
  const job = { title: "IT Intern, Summer 2027 Job Details / our team", terms: ["N/A"] };
  assert.deepEqual(cleanListing(job), { title: "IT Intern, Summer 2027", terms: ["N/A", "Summer 2027"] });
  assert.deepEqual(cleanListing({ title: "Data Intern", terms: null }), { title: "Data Intern", terms: null });
  assert.equal(cleanListing({ title: "Intern, Job Details Team", terms: null }).title, "Intern, Job Details Team");
});

test("matches one company's names without joining different companies", () => {
  assert.equal(companyKey("Trimble Inc."), companyKey("trimble"));
  assert.equal(companyKey("General Dynamics Mission Systems, Inc."), companyKey("General Dynamics Mission Systems"));
  assert.equal(companyKey("Palantir Technologies"), companyKey("Palantir"));
  assert.equal(companyKey("Rocket Lab"), companyKey("Rocket Lab USA"));
  assert.equal(companyKey("Tiffany & Co."), "tiffany & co.");
  for (const [a, b] of [["Sierra", "Sierra Nevada Corporation"], ["Honeywell", "Honeywell Technologies"], ["Uber", "Uber Freight"], ["Shield", "Shield AI"]]) {
    assert.notEqual(companyKey(a), companyKey(b));
  }
});
