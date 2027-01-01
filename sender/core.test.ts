import { strict as assert } from "node:assert";
import { test } from "node:test";
import { runTick } from "./core.ts";
import { makeDiscord } from "./discord.ts";
import type { Claim, Database, Delivery, Detail, Job, Outcome } from "./types.ts";

const job: Job = {
  identity: "private-identity", company: "Example", title: "Software Engineer", location: "Texas",
  terms: [], category: "SWE", firstSeen: "2027-08-01T00:00:00Z", url: "https://example.com/private-url",
};
const claim: Claim = {
  userId: "private-user-id", channel: "discord", kind: "jobs", discordUserId: "123456789",
  devices: [],
  prefs: { roles: ["engineer"], locations: [], terms: [], categories: [], excludeRoles: [], keepUnknownTerms: true },
  through: "2027-08-01T00:10:00Z", candidates: [{ job: 0, top: false }],
};
type Row = Delivery & { state: "queued" | "sending" | Outcome; started: number; due: number };
class FakeDatabase implements Database {
  enabled = true;
  limit = 10_000;
  pending: Claim[] = [{ ...claim }];
  jobs: Job[] = [job];
  rows: Row[] = [];
  ledgers: string[][] = [];
  clock = 0;
  tickCalls = 0;
  claimBytes = 0;
  projectedBytes = 0;
  pauseReason: string | undefined;
  crash = false;
  leases = new Map<Claim, number>();
  async alert_tick_begin() {
    this.tickCalls++;
    for (const row of this.rows) if (row.state === "sending" && this.clock - row.started >= 90_000) row.state = "unknown";
    return { sendsEnabled: this.enabled, maxSends: this.limit, allowlist: null };
  }
  async alert_claim(_worker: string, limit: number) {
    const claims = this.pending.filter(item => (this.leases.get(item) ?? 0) <= this.clock).slice(0, limit);
    for (const item of claims) this.leases.set(item, this.clock + 120_000);
    const result = { jobs: claims.length ? this.jobs : [], claims, due: claims.length };
    this.claimBytes += Buffer.byteLength(JSON.stringify(result));
    const packed = claims.map(({ candidates, ...item }) => {
      const bytes = Buffer.alloc(candidates.length * 4);
      for (const [position, { job, top }] of candidates.entries()) {
        bytes.writeInt32BE(job * 2 + Number(top), position * 4);
      }
      // Match PostgreSQL encode(..., 'base64') line wrapping in the wire estimate.
      const packedCandidates = bytes.toString("base64").match(/.{1,76}/g)?.join("\n") ?? "";
      return { ...item, packedCandidates };
    });
    this.projectedBytes += Buffer.byteLength(JSON.stringify({ jobs: result.jobs, claims: packed }));
    return result;
  }
  async alert_create_batch(...[, userId, channel, kind, identities, , deliveries]: Parameters<Database["alert_create_batch"]>) {
    const item = this.pending.find(item => item.userId === userId && item.channel === channel) ?? claim;
    this.pending = this.pending.filter(candidate => candidate !== item);
    if (kind === "jobs" && identities.length) this.ledgers.push(identities);
    return deliveries.map(({ target, payload }) => {
      const deliveryId = String(this.rows.length + 1);
      const nonce = "nonce-" + deliveryId;
      this.rows.push({ deliveryId, target, nonce, userId, channel, payload,
        discordUserId: item.discordUserId,
        device: item.devices.find(device => device.id === target) ?? null, state: "queued", started: 0, due: 0 });
      return { deliveryId, target, nonce };
    });
  }
  async alert_retries(_worker: string, limit: number) {
    return this.rows.filter(row => (row.state === "retry" || row.state === "queued") && row.due <= this.clock).slice(0, limit);
  }
  async alert_begin_send(_worker: string, deliveryId: string | number, checkOnly = false) {
    const row = this.rows.find(row => row.deliveryId === deliveryId);
    if (!this.enabled || !row || !["queued", "retry", "sending"].includes(row.state)) return false;
    if (checkOnly) return true;
    if (row.state !== "sending") row.started = this.clock;
    row.state = "sending";
    return true;
  }
  async alert_finish(_worker: string, id: string | number, outcome: Outcome, detail: Detail) {
    if (this.crash) throw new Error("private raw database failure");
    const row = this.rows.find(row => row.deliveryId === id);
    if (!row || (row.state === "queued" && !detail.openFailed)) return;
    row.state = outcome;
    row.due = this.clock + (detail.retryAfterSeconds ?? 0) * 1000;
    if (outcome === "channel_gone") row.state = "retry";
  }
  async alert_global_pause(_worker: string, reason: string) { this.pauseReason = reason; this.enabled = false; }
  ended: Record<string, unknown>[] = [];
  async alert_tick_end(_worker: string, summary: object) { this.ended.push({ ...summary }); }
}

const phoneDevices = [{ id: "device", endpoint: "https://fcm.googleapis.com/private-path", p256dh: "private-key", auth: "private-auth" }];

function setup(db: FakeDatabase, fetch: typeof globalThis.fetch, options = {}, observeOpens = false) {
  const logs: unknown[] = [];
  const now = () => db.clock;
  const discord = makeDiscord("private-token", {
    now, sleep: async ms => { db.clock += ms; },
    fetch: (url, init) => !observeOpens && String(url).endsWith("/users/@me/channels")
      ? Promise.resolve(Response.json({ id: "987654321" }))
      : fetch(url, init),
  });
  const tick = () => runTick({ db, now, discord, worker: "private-worker", site: "https://internships.example",
    log: summary => logs.push(summary), ...options });
  return { tick, logs };
}

test("dry run calls none of the mutating SQL functions", async () => {
  const db = new FakeDatabase();
  const { tick } = setup(db, async () => assert.fail("HTTP in dry run"), { dryRun: true });
  await tick();
  assert.equal(db.tickCalls, 0);
  assert.equal(db.claimBytes, 0);
  assert.equal(db.rows.length, 0);
});

test("crash after acceptance keeps the ledger and the next tick settles unknown", async () => {
  const db = new FakeDatabase();
  let posts = 0;
  const { tick, logs } = setup(db, async () => { posts++; return new Response(); });
  db.crash = true;
  await assert.rejects(tick(), /^Error: tick_failed$/);
  assert.equal(db.rows[0].state, "sending");
  assert.deepEqual(db.ledgers, [[job.identity]]);
  db.clock += 120_000;
  db.crash = false;
  await tick();
  assert.equal(posts, 1);
  assert.equal(db.rows[0].state, "unknown");
  assert.doesNotMatch(JSON.stringify(logs), /private|123456789|987654321|internships.example/);
});

test("Discord timeout after accepting retries within 90 seconds with identical nonce and body", async () => {
  for (const elapsed of [10_000, 90_000]) {
    const db = new FakeDatabase();
    const accepted = new Map();
    const bodies: string[] = [];
    const { tick } = setup(db, async (_url, init) => {
      const body = String(init?.body);
      const parsed = JSON.parse(body);
      assert.equal(parsed.enforce_nonce, true);
      assert.ok(parsed.nonce.length <= 25);
      bodies.push(body);
      if (accepted.has(parsed.nonce)) return new Response();
      accepted.set(parsed.nonce, parsed.content);
      db.clock += elapsed;
      throw new Error("private token in synthetic timeout");
    });
    await tick();
    assert.equal(bodies.length, elapsed < 90_000 ? 2 : 1);
    if (bodies.length === 2) assert.equal(bodies[1], bodies[0]);
    assert.equal(db.rows[0].state, elapsed < 90_000 ? "sent" : "unknown");
    assert.equal(accepted.size, 1);
  }
});

test("database switch is rechecked after every wait and 401 globally stops both channels", async () => {
  for (const invalidToken of [false, true]) {
    const db = new FakeDatabase();
    db.pending.push({ ...claim, userId: "private-next", channel: "phone", devices: phoneDevices });
    let posts = 0;
    const { tick } = setup(db, async () => {
      posts++;
      if (invalidToken) return new Response(null, { status: 401 });
      db.enabled = false;
      return new Response();
    }, { push: async (_device: unknown, _payload: unknown, before: () => Promise<boolean>) => {
      if (!await before()) return null;
      posts++;
      return { outcome: "sent" };
    } });
    await tick();
    await tick();
    assert.equal(posts, 1);
    assert.equal(db.pauseReason, invalidToken ? "token_invalid" : undefined);
    if (invalidToken) assert.equal(db.rows[0].state, "retry");
  }
});

test("global 429 leaves known-unsent work for the next tick", async () => {
  const db = new FakeDatabase();
  db.pending.push({ ...claim, userId: "private-next" });
  let posts = 0;
  const fetch: typeof globalThis.fetch = async () => ++posts === 1
    ? Response.json({ global: true, retry_after: 1 }, { status: 429 }) : new Response();
  await setup(db, fetch).tick();
  assert.equal(posts, 1);
  assert.equal(db.rows[0].state, "retry");
  db.clock += 120_000;
  await setup(db, fetch).tick();
  assert.equal(posts, 3);
  assert.equal(db.rows.filter(row => row.state === "sent").length, 2);
});

test("a missing DM channel is reopened on the next tick with the same delivery nonce", async () => {
  const db = new FakeDatabase();
  const paths: string[] = [];
  const bodies: string[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    paths.push(new URL(String(url)).pathname);
    if (paths.length === 1 || paths.length === 3) return Response.json({ id: paths.length === 1 ? "987654321" : "4321" });
    bodies.push(String(init?.body));
    return paths.length === 2 ? Response.json({ code: 10003 }, { status: 404 }) : new Response();
  };
  await setup(db, fetch, {}, true).tick();
  await setup(db, fetch, {}, true).tick();
  assert.deepEqual(paths, ["/api/v10/users/@me/channels", "/api/v10/channels/987654321/messages",
    "/api/v10/users/@me/channels", "/api/v10/channels/4321/messages"]);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(db.rows[0].state, "sent");
});

test("two channels at 50 and 500 people, three 500-job bursts from 22,750 open jobs", async t => {
  const openJobs = Array.from({ length: 22_750 }, (_, i) => ({ ...job, identity: String(i), title: "Software Engineer " + i }));
  for (const people of [50, 500]) {
    const db = new FakeDatabase();
    let discordPosts = 0;
    let phonePosts = 0;
    for (let burst = 0; burst < 3; burst++) {
      db.jobs = openJobs.slice(burst * 500, (burst + 1) * 500);
      const candidates = db.jobs.map((_, i) => ({ job: i, top: false }));
      db.leases.clear();
      db.pending = Array.from({ length: people }, (_, i) => [
        { ...claim, userId: "person-" + i, candidates },
        { ...claim, userId: "person-" + i, candidates, channel: "phone" as const, devices: phoneDevices },
      ]).flat();
      await setup(db, async (_url, init) => {
        assert.match(String(init?.body), /and 490 more/);
        discordPosts++;
        return new Response();
      }, { push: async (_device: unknown, payload: { body: string }, before: () => Promise<boolean>) => {
        if (!await before()) return null;
        assert.match(payload.body, /and 490 more/);
        phonePosts++;
        return { outcome: "sent" };
      } }).tick();
    }
    assert.equal(discordPosts, people * 3);
    assert.equal(phonePosts, people * 3);
    assert.equal(db.rows.filter(row => row.state === "sent").length, people * 6);
    assert.ok(db.ledgers.every(ids => ids.length === 500));
    t.diagnostic(`${people} people × three bursts: ${db.claimBytes} raw bytes, ${db.projectedBytes} projected bytes`);
    // Round up by 15% for PostgreSQL's JSONB formatting and protocol framing.
    const month = db.projectedBytes * 1.15 * 30;
    assert.ok(month < (people === 50 ? 0.3e9 : 1e9));
  }
});

test("people with nothing new don't end the run for everyone after them", async () => {
  const db = new FakeDatabase();
  const claimDue = db.alert_claim.bind(db);
  let groups = 0;
  // The database looks at 100 people a time and returns only those with new jobs.
  db.alert_claim = async (worker, limit) => ++groups <= 2 ? { jobs: [], claims: [], due: limit } : claimDue(worker, limit);
  const { tick, logs } = setup(db, async () => Response.json({ id: "1" }));
  await tick();
  assert.equal(groups, 3);
  assert.deepEqual(logs, [{ claims: 1, matched: 1, sent: 1 }]);
});

test("one account's unreadable data is counted and everyone else still gets their alert", async () => {
  const db = new FakeDatabase();
  const broken = { ...claim, userId: "broken-user", prefs: null } as unknown as Claim;
  db.pending = [broken, { ...claim }];
  let posts = 0;
  const { tick, logs } = setup(db, async () => { posts++; return new Response(); });
  await tick();
  assert.equal(posts, 1);
  assert.equal((logs[0] as { claimErrors: number }).claimErrors, 1);
  assert.doesNotMatch(JSON.stringify(logs), /broken-user/);
});

test("a crash after opening a DM leaves the message queued for the next tick", async () => {
  const db = new FakeDatabase();
  const begin = db.alert_begin_send.bind(db);
  db.alert_begin_send = async (worker, delivery, checkOnly) => {
    if (!checkOnly) throw new Error("connection lost after preflight");
    return begin(worker, delivery, checkOnly);
  };
  let posts = 0;
  const fetch = async (url: string | URL | Request) => {
    if (String(url).endsWith("/users/@me/channels")) return Response.json({ id: "4321" });
    posts++;
    return new Response();
  };
  await assert.rejects(setup(db, fetch, {}, true).tick(), /^Error: tick_failed$/);
  assert.equal(db.rows[0].state, "queued");
  db.alert_begin_send = begin;
  await setup(db, fetch, {}, true).tick();
  assert.equal(posts, 1);
  assert.equal(db.rows[0].state, "sent");
});

test("a send budget leaves excess phone devices queued without duplicating the other targets", async () => {
  const db = new FakeDatabase();
  const devices = [...phoneDevices, { ...phoneDevices[0], id: "second-device" }];
  db.pending = [{ ...claim, channel: "phone", devices }];
  db.limit = 1;
  const seen: string[] = [];
  const { tick } = setup(db, async () => assert.fail("Discord request for phone-only claim"), {
    push: async (device: { id: string }, _payload: unknown, before: () => Promise<boolean>) => {
      if (!await before()) return null;
      seen.push(device.id);
      return { outcome: "sent", code: "push_sent" };
    },
  });
  await tick();
  assert.deepEqual(seen, ["device"]);
  // The retry RPC resolves the still-current device on the next tick.
  db.rows[1].device = devices[1];
  await tick();
  assert.deepEqual(seen, ["device", "second-device"]);
  assert.equal(db.ledgers.length, 1);
});

test("failed DM opens are recorded with a delay before new work is sent", async () => {
  const db = new FakeDatabase();
  db.pending = [{ ...claim }, { ...claim, userId: "next", discordUserId: "12345" }];
  let opened = 0;
  const { tick } = setup(db, async (url) => {
    if (!String(url).endsWith("/users/@me/channels")) return new Response();
    if (++opened === 1) return new Response(null, { status: 503 });
    return Response.json({ id: "4321" });
  }, {}, true);
  await tick();
  assert.equal(db.rows[0].state, "retry");
  assert.ok(db.rows[0].due > db.clock);
  assert.equal(db.rows[1].state, "sent");
  await tick();
  assert.equal(opened, 2);
});

test("recipient-specific Discord 403s do not stop later sends", async () => {
  const db = new FakeDatabase();
  db.pending = Array.from({ length: 12 }, (_, i) => ({
    ...claim, userId: String(i), discordUserId: String(1000 + i),
  }));
  let opens = 0;
  const { tick } = setup(db, async url => {
    if (!String(url).endsWith("/users/@me/channels")) return new Response();
    return ++opens < 12 ? Response.json({ code: 50007 }, { status: 403 }) : Response.json({ id: "4321" });
  }, {}, true);
  await tick();
  assert.equal(opens, 12);
  assert.equal(db.rows.at(-1)?.state, "sent");
});

test("Discord ignores stale destinations and opens for the linked recipient", async () => {
  const db = new FakeDatabase();
  const paths: string[] = [];
  const stale = { ...claim, dmChannelId: "999999" };
  db.pending = [stale];
  await setup(db, async (url, init) => {
    paths.push(new URL(String(url)).pathname);
    if (paths.length === 1) {
      assert.deepEqual(JSON.parse(String(init?.body)), { recipient_id: claim.discordUserId });
      return Response.json({ id: "4321" });
    }
    return new Response();
  }, {}, true).tick();
  assert.deepEqual(paths, ["/api/v10/users/@me/channels", "/api/v10/channels/4321/messages"]);
});

test("filters check every copy before choosing one copy per posting", async () => {
  const db = new FakeDatabase();
  db.jobs = [
    { ...job, identity: "a", title: "Software Internship", group: 1 },
    { ...job, identity: "b", title: "Software Intern", group: 1 },
    { ...job, identity: "c", title: "Software Intern", group: 1 },
  ];
  db.pending = [{ ...claim, prefs: { ...claim.prefs, roles: ["software intern"] },
    candidates: db.jobs.map((_, i) => ({ job: i, top: false })) }];
  await setup(db, async () => new Response()).tick();
  assert.deepEqual(db.ledgers, [["b"]]);
});

const confirmations = (count: number): Claim[] => Array.from({ length: count }, (_, i) =>
  ({ ...claim, userId: "new-" + i, kind: "confirm", candidates: [] }));

test("a rush of sign-ups sends 20 confirmations a run and leaves the rest for the next", async () => {
  const db = new FakeDatabase();
  db.pending = [...confirmations(45), { ...claim }];
  let posts = 0;
  const { tick } = setup(db, async () => { posts++; return new Response(); });
  const sent = [];
  for (let run = 0; run < 3; run++) {
    await tick();
    sent.push(posts);
    db.clock += 600_000;
  }
  // The first run also delivers the one person waiting for jobs.
  assert.deepEqual(sent, [21, 41, 46]);
  assert.equal(db.rows.every(row => row.state === "sent"), true);
});

test("queued confirmations count toward the limit for new people, and queued job alerts do not", async () => {
  const run = async (kind: "confirm" | "jobs" | undefined) => {
    const db = new FakeDatabase();
    db.pending = [];
    db.rows = Array.from({ length: 30 }, (_, i) => ({ deliveryId: String(i), target: "discord", nonce: "n" + i, userId: "u" + i, channel: "discord",
      payload: { content: "x", allowed_mentions: { parse: [] }, flags: 4 }, discordUserId: "123456789", device: null, kind, state: "queued", started: 0, due: 0 }));
    await setup(db, async () => new Response()).tick();
    return db.rows.filter(row => row.state === "sent").length;
  };
  assert.equal(await run("confirm"), 20);
  assert.equal(await run(undefined), 20);
  assert.equal(await run("jobs"), 30);
});

test("Discord's spam flag turns sending off after one try and keeps the message", async () => {
  const db = new FakeDatabase();
  db.pending = confirmations(5);
  let calls = 0;
  const { tick } = setup(db, async () => { calls++; return Response.json({ code: 20026 }, { status: 403 }); }, {}, true);
  await tick();
  db.clock += 600_000;
  await tick();
  assert.equal(calls, 1);
  assert.equal(db.pauseReason, "bot_flagged");
  assert.equal(db.rows[0].state, "retry");
});

function phoneClaims(count: number) {
  return Array.from({ length: count }, (_, n): Claim => ({
    ...claim, userId: `phone-${n}`, channel: "phone", discordUserId: null, devices: [{ ...phoneDevices[0], id: `device-${n}` }],
  }));
}

test("phone alerts that are all refused are kept, reported, and stop after three", async () => {
  const db = new FakeDatabase();
  db.pending = [...phoneClaims(8), { ...claim }];
  let pushes = 0;
  const push = async (_device: unknown, _payload: unknown, before: () => Promise<boolean>) => {
    if (!await before()) return null;
    pushes++;
    return { outcome: "retry", code: "push_refused", retryAfterSeconds: 3600 } as const;
  };
  const { tick } = setup(db, async () => Response.json({ id: "1" }), { push });
  await tick();
  assert.equal(pushes, 3);
  assert.deepEqual(db.rows.filter(row => row.channel === "phone").map(row => row.state), ["retry", "retry", "retry"]);
  assert.equal(db.pending.length, 5, "the other five digests are still waiting, not used up");
  assert.equal(db.rows.find(row => row.channel === "discord")?.state, "sent", "Discord carries on");
  assert.equal(db.ended[0].error, "phone_rejected");
});

test("one phone with an old key doesn't raise the alarm while others work", async () => {
  const db = new FakeDatabase();
  db.pending = phoneClaims(8);
  const push = async (device: { id: string }, _payload: unknown, before: () => Promise<boolean>) => {
    if (!await before()) return null;
    return device.id === "device-0" ? { outcome: "retry", code: "push_refused", retryAfterSeconds: 3600 } as const
      : { outcome: "sent", code: "push_sent" } as const;
  };
  await setup(db, async () => Response.json({ id: "1" }), { push }).tick();
  assert.equal(db.rows.filter(row => row.state === "sent").length, 7);
  assert.equal(db.ended[0].error, undefined);
  assert.equal(db.ended[0].phoneSent, 7);
});

test("a channel people turned on but that can't send is reported, and keeps its digests", async () => {
  for (const [options, error] of [[{}, "channel_not_set_up"], [{ problem: "phone_key_invalid" }, "phone_key_invalid"]] as const) {
    const db = new FakeDatabase();
    db.pending = [...phoneClaims(1), { ...claim }];
    await setup(db, async () => Response.json({ id: "1" }), options).tick();
    assert.equal(db.ended[0].error, error);
    assert.equal(db.pending.length, 1);
    assert.equal(db.rows[0].state, "sent");
  }
  const quiet = new FakeDatabase();
  await setup(quiet, async () => Response.json({ id: "1" })).tick();
  assert.equal(quiet.ended[0].error, undefined, "no phones turned on, so nothing is missing");
});

test("a message isn't started too close to the deadline to finish", async () => {
  const db = new FakeDatabase();
  const create = db.alert_create_batch.bind(db);
  db.alert_create_batch = async (...args) => { db.clock += 105_000; return create(...args); };
  const begin = db.alert_begin_send.bind(db);
  db.alert_begin_send = async (...args) => { db.clock += 3_000; return begin(...args); };
  let posts = 0;
  const { tick } = setup(db, async () => { posts++; return Response.json({ id: "1" }); });
  await tick();
  assert.equal(posts, 0);
  assert.equal(db.rows[0].state, "queued", "so the next run sends it");
});

test("people who were never tried keep all their retries", async () => {
  const db = new FakeDatabase();
  db.pending = ["1", "2", "3"].map(n => ({ ...claim, userId: n, discordUserId: "12345" + n }));
  let opens = 0;
  const { tick } = setup(db, async () => { opens++; return Response.json({ code: 40003 }, { status: 400 }); }, {}, true);
  await tick();
  assert.equal(opens, 1);
  assert.deepEqual(db.rows.map(row => row.state), ["retry", "queued", "queued"]);
});

test("a season only in the title counts, as it does in the feed", async () => {
  const db = new FakeDatabase();
  db.jobs = [{ ...job, title: "Software Engineer Intern - Summer 2027", terms: [] }];
  db.pending = [{ ...claim, prefs: { ...claim.prefs, terms: ["Summer 2027"], keepUnknownTerms: false } }];
  await setup(db, async () => Response.json({ id: "1" })).tick();
  assert.deepEqual(db.ledgers, [["private-identity"]]);

  const untitled = new FakeDatabase();
  untitled.jobs = [{ ...job, identity: "untitled", title: null }, job];
  untitled.pending = [{ ...claim, candidates: [{ job: 0, top: false }, { job: 1, top: false }] }];
  await setup(untitled, async () => Response.json({ id: "1" })).tick();
  assert.equal(untitled.ended[0].claimErrors, undefined, "a posting with no title stops nobody's alert");
  assert.deepEqual(untitled.ledgers, [["private-identity"]]);
});
