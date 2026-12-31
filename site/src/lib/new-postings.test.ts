import assert from "node:assert/strict";
import test from "node:test";
import { newPostingGroups, scanNewPostings } from "./new-postings.ts";

const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const direct = (job: number, board = "acme") => ({ id: `greenhouse:${board}:${job}`, url: "" });
const positive = { id: 1, content: "<p>Pay is &dollar;25 per hour. Visa sponsorship is available.</p>" };
const json = (value: unknown) => Response.json(value);

test("only supported boards are selected and list copies share the same request", async () => {
  const rows = [
    direct(1), direct(2),
    { id: "simplify:1", url: "https://job-boards.greenhouse.io/acme/jobs/1" },
    { id: "vanshb03:2", url: `https://jobs.lever.co/company.eu/${uuid}/apply` },
    { id: "ashby:other:abc", url: "" },
    { id: "jobright:1", url: "https://job-boards.greenhouse.io/acme/jobs/1" },
    { id: "workday:acme:1", url: "" },
    { id: "smartrecruiters:acme:1", url: "https://job-boards.greenhouse.io/acme/jobs/1" },
    { id: "simplify:3", url: "https://boards.greenhouse.io@bad.test/acme/jobs/1" },
    { id: "simplify:4", url: "https://jobs.smartrecruiters.com/acme/123-test" },
  ];
  const requests: string[] = [];
  const result = await scanNewPostings(rows, { fetchBoard: async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    if (url.includes("greenhouse")) {
      assert.match(url, /\/acme\/jobs\?/);
      return json({ jobs: [positive, { id: 2, content: "Apply here." }, { ...positive, id: 3 }] });
    }
    if (url.includes("lever")) {
      assert.match(url, new RegExp(`/company\\.eu/${uuid}\\?mode=json$`));
      return json({ id: uuid, descriptionPlain: "Apply here." });
    }
    assert.match(url, /posting-api\/job-board\/other\?includeCompensation=true$/);
    return json({ jobs: [{ id: "abc", descriptionPlain: "Apply here." }] });
  } });
  assert.equal(requests.length, 3);
  assert.equal(result.eligible, 5);
  assert.equal(result.checked, 5);
  assert.deepEqual(result.rows.find(row => row.job_id === "simplify:1")?.signals, {
    pay: "Pay is $25 per hour.", sponsorship: "welcome",
  });
  assert.deepEqual(result.rows.find(row => row.job_id === "greenhouse:acme:2")?.signals, {});
});

test("a failed board and bad posting do not discard valid answers", async () => {
  const result = await scanNewPostings([direct(1, "down"), direct(1, "bad"), direct(1), direct(2)], {
    fetchBoard: async url => {
      if (url.includes("/down/")) throw new Error("unavailable");
      if (url.includes("/bad/")) return json({ jobs: { id: 1 } });
      return json({ jobs: [null, { id: 1, content: 12 }, positive] });
    },
  });
  assert.equal(result.failed, 2);
  assert.equal(result.checked, 1);
  assert.equal(result.rows[0].job_id, "greenhouse:acme:1");
});

test("rows carry the wall time from their board response", async t => {
  let wall = 1_800_000_000_000;
  t.mock.method(Date, "now", () => wall);
  const result = await scanNewPostings([direct(1), direct(2)], {
    now: () => 0,
    fetchBoard: async () => {
      const response = json({ jobs: [positive, { ...positive, id: 2 }] });
      const read = response.json.bind(response);
      response.json = () => {
        wall += 25_000;
        return read();
      };
      return response;
    },
  });
  assert.deepEqual(result.rows.map(row => row.scanned_ms), [1_800_000_000_000, 1_800_000_000_000]);
});

test("300 jobs, four in flight, and a shared deadline bound requests", async () => {
  const rows = Array.from({ length: 305 }, (_, i) => direct(i, `board-${i}`));
  assert.equal(newPostingGroups(rows).groups.length, 300);
  let calls = 0, running = 0, peak = 0, time = 0;
  const result = await scanNewPostings(rows, {
    now: () => time,
    fetchBoard: async () => {
      calls++;
      running++;
      peak = Math.max(peak, running);
      await Promise.resolve();
      running--;
      time = 60_000;
      return json({ jobs: [] });
    },
  });
  assert.equal(result.eligible, 305);
  assert.equal(calls, 4);
  assert.equal(peak, 4);
  assert.equal(result.attempted, 4);
});

test("unrecognized or empty input needs no board requests", async () => {
  for (const rows of [[], [{ id: "simplify:1", url: "https://example.test" }]]) {
    const result = await scanNewPostings(rows, { fetchBoard: async () => assert.fail("unexpected request") });
    assert.deepEqual(result, { eligible: 0, attempted: 0, checked: 0, failed: 0, rows: [] });
  }
});

test("new grad board IDs share one board scan and retain the original posting key", async () => {
  const grad = { id: "new_grad:greenhouse:acme:1", url: "https://example.test/custom-job" };
  const requests: string[] = [];
  const scan = await scanNewPostings([direct(1), grad], { fetchBoard: async (url) => {
    requests.push(url);
    return json(positive);
  } });
  assert.equal(requests.length, 1);
  assert.deepEqual(scan.rows.map(row => row.job_id), [direct(1).id, grad.id]);
  assert.equal(scan.rows[1].signals.sponsorship, "welcome");
});
