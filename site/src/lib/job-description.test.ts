import assert from "node:assert/strict";
import { test } from "node:test";
import { boardReference, postingUrl, trackerHref } from "./job-link.ts";
import { descriptionText, loadDescription } from "./job-description.ts";

const uuid = "fb2168b2-a1a5-4c79-b611-43b043ae994c";

test("recognizes supported source IDs and direct board links from aggregators", () => {
  assert.deepEqual(boardReference("greenhouse:acme:123", "https://example.org/jobs"), {
    source: "greenhouse", board: "acme", job: "123",
  });
  for (const host of ["boards.greenhouse.io", "job-boards.greenhouse.io"]) {
    assert.equal(boardReference("simplify:1", `https://${host}/acme/jobs/123?ref=feed`)?.job, "123");
  }
  assert.equal(boardReference("simplify:1", `https://jobs.ashbyhq.com/acme/${uuid}/application`)?.source, "ashby");
  assert.equal(boardReference("simplify:1", `https://jobs.lever.co/acme/${uuid}/apply`)?.source, "lever");
});

test("unsupported links never become board requests", () => {
  assert.equal(boardReference("simplify:1", "https://boards.greenhouse.io.example.org/acme/jobs/123"), null);
  assert.equal(boardReference("ashby:../other:123", "https://example.org"), null);
  assert.equal(boardReference("jobright:1", "https://jobright.ai/jobs/123"), null);
  for (const raw of ["", "/bad", "javascript:alert(1)", "https://test@example.org"]) {
    assert.equal(postingUrl(raw), null);
  }
});

test("board markup becomes readable text while plain technical symbols are preserved", () => {
  assert.equal(descriptionText("&amp;lt;p&amp;gt;R&amp;amp;D&amp;lt;/p&amp;gt;", true), "R&D");
  assert.equal(descriptionText("<style>hide</style><ul><li>SQL</li><li>C++</li></ul>", true), "• SQL\n\n• C++");
  assert.equal(descriptionText("C++ & Python <3"), "C++ & Python <3");
});

test("each adapter uses the selected job only", async (t) => {
  const ref = { board: "acme", job: uuid };
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({
    id: uuid, content: "&lt;p&gt;Hello&lt;/p&gt;", descriptionPlain: "Overview",
    lists: [{ text: "Skills", content: "<li>SQL</li>" }],
    jobs: [{ id: "unrelated", descriptionPlain: "Other" }, { id: uuid, descriptionPlain: "Correct" }],
  }));
  assert.equal(await loadDescription({ ...ref, source: "ashby" }), "Correct");
  assert.equal(await loadDescription({ ...ref, source: "lever" }), "Overview\n\nSkills\n• SQL");
  assert.equal(await loadDescription({ ...ref, source: "greenhouse" }), "Hello");
  assert.equal(await loadDescription({ ...ref, source: "ashby", job: "missing" }), "");
  assert.equal(await loadDescription({ ...ref, source: "lever", job: "missing" }), "");
  assert.equal(fetchMock.mock.callCount(), 5);
});

test("missing listings fall back and temporary board failures can be retried", async (t) => {
  const ref = { source: "greenhouse", board: "acme", job: "42" };
  const mock = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  assert.equal(await loadDescription(ref), "");
  mock.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(loadDescription(ref), /unavailable/);
});

test("board compensation retains currency, period and location without guessing a period", async (t) => {
  const ref = { board: "acme", job: uuid };
  t.mock.method(globalThis, "fetch", async () => Response.json({
    id: uuid,
    pay_input_ranges: [
      { title: "NYC", min_cents: 1825, max_cents: 2200, currency_type: "USD" },
      { title: "Invalid", min_cents: 50, max_cents: 10, currency_type: "USD" },
    ],
    salaryRange: { currency: "CAD", min: 33, max: 33, interval: "hour" },
    jobs: [{ id: uuid, compensation: { compensationTierSummary: "$27 – $32 per hour" } }],
  }));
  assert.equal(await loadDescription({ ...ref, source: "greenhouse" }), "Compensation: NYC · USD 18.25 – 22");
  assert.equal(await loadDescription({ ...ref, source: "lever" }), "Compensation: CAD 33 per hour");
  assert.equal(await loadDescription({ ...ref, source: "ashby" }), "Compensation: $27 – $32 per hour");
});

test("individual detail endpoints use only verified IDs and return plain text", async t => {
  const job = "a".repeat(24);
  const href = `https://jobright.ai/jobs/info/${job}?tracking=123`;
  assert.equal(boardReference("jobright:other", href), null);
  const ref = boardReference(`jobright:${job}`, href)!;
  const mock = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, `https://jobright.ai/jobs/info/${job}`);
    return new Response(`<script type="application/ld+json">{"@type":"JobPosting","identifier":{"value":"${job}"},"description":"<p>Role</p>"}</script>`);
  });
  assert.equal(await loadDescription(ref), "Role");
  mock.mock.mockImplementation(async () => Response.json({ id: "123", jobAd: { sections: {
    qualifications: { text: "<p>SQL</p>" }, jobDescription: { text: "<p>Data</p>" },
  } } }));
  const smart = boardReference("simplify:1", "https://jobs.smartrecruiters.com/Example/123-role")!;
  assert.equal(await loadDescription(smart), "Data\n\nSQL");
  assert.equal(await loadDescription({ ...smart, job: "124" }), "");
  assert.equal(boardReference("simplify:1", `https://jobs.ashbyhq.com/persona.ai/${uuid}`)?.board, "persona.ai");
});

test("tracker links use the same URL check as the feed", () => {
  assert.equal(trackerHref("javascript:alert(1)"), null);
  assert.equal(trackerHref("ftp://example.org/job"), null);
  assert.equal(trackerHref("https://user:pw@example.org/job"), null);
  assert.equal(trackerHref("https://example.org/job?x=1"), "https://example.org/job?x=1");
});

test("new grad IDs use the supported direct-board description adapters", async (t) => {
  for (const source of ["greenhouse", "ashby", "lever"]) {
    const job = source === "greenhouse" ? "123" : uuid;
    assert.deepEqual(boardReference(`new_grad:${source}:acme:${job}`, "https://example.test/custom"), { source, board: "acme", job });
  }
  assert.equal(boardReference("new_grad:workday:acme:123", ""), null);
  assert.equal(boardReference("new_grad:lever:../other:123", ""), null);
  const ref = boardReference("new_grad:greenhouse:acme:123", "")!;
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ id: 123, content: "<p>The role description.</p>" }));
  assert.equal(await loadDescription(ref), "The role description.");
  assert.match(String(fetchMock.mock.calls[0].arguments[0]), /greenhouse\.io\/v1\/boards\/acme\/jobs\/123\?pay_transparency=true$/);
});
