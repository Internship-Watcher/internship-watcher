import { strict as assert } from "node:assert";
import { createECDH, createHash } from "node:crypto";
import { test } from "node:test";
import { makeDiscord } from "./discord.ts";
import { makePush, allowedPushEndpoint, validPhoneKeys } from "./push.ts";
import { accountRef, renderDiscord, renderPhone } from "./render.ts";

const site = "https://internships.example";
const device = { id: "device", endpoint: "https://fcm.googleapis.com/private-endpoint", p256dh: "private-key", auth: "private-auth" };
const payload = { title: "INTRN", body: "New role", url: "/", tag: "intrn-alerts" };
const good = async () => true;
const message = renderDiscord("test", [], site, "0123456789abcdef0123456789abcdef");

test("Discord outcomes use only contract codes", async () => {
  const cases = [
    [401, 0, "retry", "token_invalid"],
    [403, 50007, "user_blocked"],
    [403, 50278, "not_in_server"],
    [404, 10013, "user_blocked"],
    [404, 10003, "channel_gone"],
    [400, 40003, "retry"],
    [400, 40001, "failed"],
    [503, 0, "uncertain"],
  ] as const;
  for (const [status, code, outcome, pause] of cases) {
    const discord = makeDiscord("private-token", { fetch: async () => Response.json({ code }, { status }) });
    const result = await discord.send("123", message, "nonce", good);
    assert.equal(result?.outcome, outcome, String(code));
    assert.equal(result?.pause, pause);
    if (code === 40003) assert.equal(result?.retryAfterSeconds, 600);
  }
});

test("Discord shares bucket waits by major route, rechecks after waiting and stays below five requests a second", async () => {
  let now = 0;
  const times: number[] = [];
  const guards: number[] = [];
  const discord = makeDiscord("private-token", {
    now: () => now,
    sleep: async ms => { now += ms; },
    fetch: async () => {
      times.push(now);
      return new Response(null, { headers: {
        "X-RateLimit-Bucket": "bucket", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset-After": "1.25",
      } });
    },
  });
  for (const channel of ["123", "456", "789", "120", "130", "140", "123"]) {
    await discord.send(channel, message, "nonce", async () => { guards.push(now); return true; });
  }
  assert.deepEqual(times, [0, 210, 420, 630, 840, 1050, 1260]);
  assert.deepEqual(times, guards);
  await discord.send("123", message, "nonce", async () => { guards.push(now); return false; });
  assert.equal(now, 2510);
  assert.equal(times.length, 7);
});

test("route and shared 429s defer the route, and global 429 ends the tick", async () => {
  for (const scope of ["user", "shared", "global"]) {
    let calls = 0;
    const discord = makeDiscord("private-token", { fetch: async () => {
      calls++;
      return Response.json({ retry_after: 1.5 }, { status: 429, headers: { "X-RateLimit-Scope": scope } });
    } });
    const result = await discord.send("123", message, "nonce", good);
    assert.equal(result?.outcome, "retry");
    assert.equal(result?.retryAfterSeconds, 2);
    assert.equal(result?.stop ?? false, scope === "global");
    assert.equal(await discord.send("123", message, "nonce", good).then(r => r?.outcome), "retry");
    assert.equal(calls, 1);
  }
  const discord = makeDiscord("private-token", { fetch: async () =>
    Response.json({ global: true, retry_after: 1 }, { status: 429 }) });
  assert.equal((await discord.send("123", message, "nonce", good))?.stop, true);
});

test("eleven invalid Discord requests stop the tick, and shared 429s do not count", async () => {
  let now = 0;
  for (const shared of [false, true]) {
    const discord = makeDiscord("private-token", { now: () => now, sleep: async ms => { now += ms; },
      fetch: async () => new Response(null, { status: 429, headers: { "X-RateLimit-Scope": shared ? "shared" : "user" } }) });
    for (let id = 1; id <= 12; id++) {
      const result = await discord.send(String(id), message, "nonce", good);
      assert.equal(result?.stop ?? false, !shared && id >= 11);
    }
  }
});

test("opening DMs too fast defers later opens for ten minutes", async () => {
  let calls = 0;
  const discord = makeDiscord("private-token", { fetch: async () => {
    calls++;
    return Response.json({ code: 40003 }, { status: 400 });
  } });
  assert.equal((await discord.open("123")).result?.retryAfterSeconds, 600);
  assert.equal((await discord.open("456")).result?.retryAfterSeconds, 600);
  assert.equal(calls, 1);
});

test("Discord content is bounded, inert, and lists up to ten roles", () => {
  const jobs = Array.from({ length: 500 }, (_, i) => ({
    identity: String(i), title: "@everyone <@123> [click](https://evil.example) **" + "🚀".repeat(250),
    company: "Company", location: null, terms: [], category: null, firstSeen: "", url: "https://evil.example",
  }));
  const discord = renderDiscord("jobs", jobs, site, "0123456789abcdef0123456789abcdef");
  assert.ok(discord.content.length <= 2_000);
  assert.match(discord.content, /and 490 more/);
  assert.doesNotMatch(discord.content, /@everyone|<@123>|\]\(https:\/\/evil/);
  assert.deepEqual(discord.allowed_mentions, { parse: [] });
  assert.equal(discord.flags, 4);
  assert.equal(discord.components?.[0].components[0].custom_id, "alerts:pause_week:0123456789abcdef0123456789abcdef");
  assert.equal(discord.components?.[0].components[1].custom_id, "alerts:stop:0123456789abcdef0123456789abcdef");
  assert.equal(discord.components?.[0].components[2].url, site + "/settings#alerts");
  assert.equal(renderDiscord("jobs", jobs, site).components, undefined);
  const phone = renderPhone("jobs", jobs);
  assert.equal(phone.url, "/");
  assert.match(phone.body, /and 490 more/);
  assert.ok(new TextEncoder().encode(JSON.stringify(phone)).length < 3800);
});

test("push endpoint accepts only the contractual HTTPS hosts", () => {
  for (const host of ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com",
    "other.push.apple.com", "wns.notify.windows.com"]) {
    assert.equal(allowedPushEndpoint("https://" + host + "/some/path"), true);
  }
  for (const endpoint of [
    "http://fcm.googleapis.com/a", "https://fcm.googleapis.com:443/a", "https://fcm.googleapis.com:8443/a",
    "https://fcm.googleapis.com/hi#", "https://@fcm.googleapis.com/a", "https://name@fcm.googleapis.com/a",
    "https://fcm.googleapis.com.evil.example/a", "https://evilpush.apple.com/a",
    "https://push.apple.com/a", "https://fcm.googleapis.com./a", "https://fcm.googleapis.com\\foo",
  ]) assert.equal(allowedPushEndpoint(endpoint), false, endpoint);
});

test("each push has its own topic and tag so none replaces another, has a TTL, rejects redirects and removes expired devices", async () => {
  for (const [status, outcome] of [[201, "sent"], [302, "failed"], [400, "retry"], [401, "retry"], [403, "retry"], [413, "failed"], [404, "device_gone"], [410, "device_gone"]] as const) {
    let requests = 0;
    const push = makePush((subscription, json, options) => {
      assert.deepEqual(subscription, { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } });
      assert.deepEqual(JSON.parse(json), { ...payload, tag: "nonce-1" });
      assert.equal(options.topic, "nonce-1");
      assert.ok(options.TTL > 0 && options.TTL <= 3600);
      return { method: "POST", headers: {}, body: null };
    }, async (endpoint, init) => {
      requests++;
      assert.equal(endpoint, device.endpoint);
      assert.equal(init?.redirect, "manual");
      return new Response(null, { status, headers: { Location: "https://evil.example" } });
    });
    assert.equal((await push(device, payload, good, "nonce-1"))?.outcome, outcome);
    assert.equal((await push({ ...device, endpoint: "https://evil.example/a" }, payload, good, "nonce-1"))?.outcome, "failed");
    assert.equal(requests, 1);
  }
});

test("Discord's spam flag stops everything and asks for a pause, whatever the status", async () => {
  for (const status of [400, 403, 429]) {
    for (const call of ["open", "send"] as const) {
      const discord = makeDiscord("private-token", { fetch: async () => Response.json({ code: 20026 }, { status }) });
      const result = call === "open" ? (await discord.open("123")).result : await discord.send("123", message, "nonce", good);
      assert.deepEqual([result?.outcome, result?.stop, result?.pause], ["retry", true, "bot_flagged"], call + " " + status);
    }
  }
});

test("new people are opened two seconds apart, and everyone else keeps the normal pace", async () => {
  let now = 0;
  const times: number[] = [];
  const discord = makeDiscord("private-token", { now: () => now, sleep: async ms => { now += ms; },
    fetch: async () => { times.push(now); return Response.json({ id: "55" }); } });
  for (const newPerson of [true, true, false, false, true]) await discord.open("123", good, newPerson);
  assert.deepEqual(times, [0, 2000, 2210, 2420, 4000]);
});

const role = (fields: object) => ({ identity: "1", title: "Software Intern", company: "Acme", location: null, terms: [], category: null,
  firstSeen: "", url: "https://jobs.example/1", ...fields });

test("each role in a Discord message links to its posting", () => {
  const { content } = renderDiscord("jobs", [
    role({}),
    role({ title: "Intern [2027] (SWE)", url: "https://jobs.example/a b?x=<y>&z=(1)" }),
    role({ title: "No link", url: "javascript:alert(1)" }),
    role({ title: "Missing link", url: "" }),
    role({ title: "Huge link", url: "https://jobs.example/" + "a".repeat(600) }),
  ], site);
  const lines = content.split("\n");
  assert.equal(lines[1], "Acme · [Software Intern](<https://jobs.example/1>)");
  assert.equal(lines[2], "Acme · [Intern \\[2027\\] \\(SWE\\)](<https://jobs.example/a%20b?x=%3Cy%3E&z=(1)>)");
  assert.deepEqual(lines.slice(3, 6), ["Acme · No link", "Acme · Missing link", "Acme · Huge link"]);
  assert.doesNotMatch(content, /javascript/);
});

test("roles that do not fit in one Discord message are counted, never cut off", () => {
  const jobs = Array.from({ length: 12 }, (_, i) => role({ identity: String(i), url: "https://jobs.example/" + i + "/" + "a".repeat(300) }));
  const { content } = renderDiscord("jobs", jobs, site, "0123456789abcdef0123456789abcdef");
  const shown = content.match(/\(<https:\/\/jobs\.example\/\d+\/a{300}>\)/g)?.length ?? 0;
  assert.ok(content.length <= 2_000 && shown >= 4 && shown < 10, String(shown));
  assert.match(content, new RegExp("and " + (12 - shown) + " more\n"));
  // Links as long as almost all of ours still leave room for ten.
  const usual = renderDiscord("jobs", jobs.map((job, i) => ({ ...job, url: "https://jobs.example/" + i + "/" + "a".repeat(110) })), site, "0123456789abcdef0123456789abcdef").content;
  assert.match(usual, /and 2 more\n/);
});

test("phone keys must be a real, matching pair with a contact address", () => {
  const pair = () => {
    const keys = createECDH("prime256v1");
    keys.generateKeys();
    return { publicKey: keys.getPublicKey("base64url"), privateKey: keys.getPrivateKey().toString("base64url").padStart(43, "A") };
  };
  const good = pair(), other = pair();
  const subject = "mailto:alerts@example.org";
  assert.equal(validPhoneKeys(good.publicKey, good.privateKey, subject), true);
  assert.equal(validPhoneKeys(good.publicKey, good.privateKey, "https://internships.example"), true);
  for (const [publicKey, privateKey, contact] of [
    [other.publicKey, good.privateKey, subject], [good.privateKey, good.publicKey, subject],
    ["", good.privateKey, subject], [good.publicKey, "not a key", subject],
    [good.publicKey + "=", good.privateKey, subject], [good.publicKey, good.privateKey, "alerts@example.org"],
  ]) assert.equal(validPhoneKeys(publicKey, privateKey, contact), false);
});

test("an account reference doesn't show the account's ID", () => {
  const ref = accountRef("00000000-0000-0000-0000-00000000000a");
  assert.match(ref, /^[0-9a-f]{32}$/);
  assert.equal(ref, createHash("sha256").update("00000000-0000-0000-0000-00000000000a").digest("hex").slice(0, 32));
});
