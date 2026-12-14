import assert from "node:assert/strict";
import test from "node:test";
import { jobrightPosting } from "./jobright.ts";

const ldHtml = (data: unknown) =>
  `<script type="application/ld+json">${typeof data === "string" ? data : JSON.stringify(data)}</script>`;

test("returns null for malformed JSON-LD", () => {
  assert.equal(jobrightPosting(ldHtml("{bad"), "job-1"), null);
});

test("returns null for mismatched identifier", () => {
  const html = ldHtml({ "@type": "JobPosting", identifier: { value: "other" }, description: "Role" });
  assert.equal(jobrightPosting(html, "job-1"), null);
});

test("returns description and hourly USD salaryRange", () => {
  const html = ldHtml({
    "@type": "JobPosting",
    identifier: { value: "job-1" },
    description: "<p>Build APIs</p>",
    baseSalary: { currency: "USD", value: { minValue: 60, maxValue: 85, unitText: "HOUR" } },
  });
  assert.deepEqual(jobrightPosting(html, "job-1"), {
    description: "<p>Build APIs</p>",
    salaryRange: { currency: "USD", min: 60, max: 85, interval: "hour" },
  });
});

test("returns description without salaryRange when salary is missing", () => {
  const html = ldHtml({ "@type": "JobPosting", identifier: { value: "job-1" }, description: "<p>Role</p>" });
  const posting = jobrightPosting(html, "job-1");
  assert.ok(posting);
  assert.equal(posting.description, "<p>Role</p>");
  assert.equal(posting.salaryRange, undefined);
});
