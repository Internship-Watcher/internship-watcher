#!/usr/bin/env node
// Runs the built Next.js application in-process. No socket or live credentials are needed.
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { Duplex } from "node:stream";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

const { values } = parseArgs({ options: {
  dir: { type: "string", default: "." },
  people: { type: "string", default: "100" },
  samples: { type: "string", default: "40" },
  "cold-starts": { type: "string", default: "1000" },
  "cdn-misses": { type: "string", default: "43200" },
  "changes-per-day": { type: "string", default: "60" },
  "public-mb": { type: "string", default: "436" },
  "refreshes": { type: "string", default: "8600" },
  deployments: { type: "string", default: "2" },
  "icon-revisions": { type: "string", default: "2" },
  "start-units": { type: "string", default: "25" },
  "check-units": { type: "string", default: "8" },
  before: { type: "boolean" },
  "cold-kind": { type: "string", default: "page" },
  "cold-only": { type: "boolean" },
} });
const integer = name => {
  const value = Number(values[name]);
  assert(Number.isSafeInteger(value) && value > 0, `--${name} must be a positive integer`);
  return value;
};
const dir = resolve(values.dir);
await stat(resolve(dir, ".next/BUILD_ID"));
const people = integer("people"), samples = integer("samples");
const wallNow = Date.now;
const now = wallNow(), MIN = 60_000;
let simulatedNow;
Date.now = () => simulatedNow ?? wallNow();
const project = "https://load-check.invalid";
const viewer = { id: "00000000-0000-4000-a000-000000000001", email: "reader@example.test", user_metadata: { full_name: "Fixture Reader" } };
Object.assign(process.env, {
  NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
  NEXT_PUBLIC_SUPABASE_URL: project, NEXT_PUBLIC_SUPABASE_ANON_KEY: "fixture",
  POSTING_INDEX_SOURCE: "supabase", SUPABASE_SERVICE_ROLE_KEY: "fixture",
});
// Disable hosted cache behavior. Shared feed-payload traffic is projected separately below.
delete process.env.VERCEL;

const domains = JSON.parse(await readFile(new URL("../src/lib/company-domains.json", import.meta.url)));
const companies = Object.keys(domains);
const titles = ["Software Engineering", "Design", "Data Science", "Mechanical Engineering", "Product", "Robotics"];
const jobs = Array.from({ length: 22_750 }, (_, row) => {
  const i = (row * 7919) % 22_750;
  const id = `ashby:fixture-${i % 173}:${i.toString(36)}-${(i * 71237).toString(36)}`;
  return {
    id, identity: id, member_identities: [id], company: companies[i % companies.length],
    title: `${titles[i % titles.length]} Intern – Team ${i}`, location: ["Seattle, WA", "Austin, TX", "Remote", "New York, NY"][i % 4],
    url: `https://jobs.example.test/positions/${id}`, source: "ashby", category: null,
    terms: i % 7 ? [] : ["Summer 2027"], first_seen: new Date(now - (i < 10 ? i + 1 : i + 60) * MIN).toISOString(),
    last_seen: new Date(now - (i % 200) * MIN).toISOString(),
  };
});
const head = { version: 100, updatedAt: now - MIN };
const postingHead = { snapshot: now - 5 * MIN, signals: 1, published: now - MIN, fullPublished: now - 5 * MIN };
const signal = i => ({ pay: `$${20 + i % 48}–$${44 + i % 70}/hour`, sponsorship: i % 3 ? "welcome" : "no" });
const status = { updated: postingHead.snapshot, closed: [], offers: [] };

function packed(data) {
  const body = JSON.stringify(data);
  return { body, bytes: gzipSync(body).length };
}
const empty = packed([]);
const replies = new Map([
  ["/auth/v1/user", packed({ ...viewer, aud: "authenticated", role: "authenticated",
    app_metadata: { provider: "google", providers: ["google"] },
    identities: [{ id: viewer.id, identity_id: viewer.id, provider: "google", identity_data: { ...viewer, email_verified: true } }] })],
  ["/rest/v1/rpc/feed_change_head", packed(head)],
  ["/rest/v1/rpc/read_feed_changes", packed({ ...head, jobs, removed: [], companies: companies.slice(0, 30) })],
  ["/rest/v1/rpc/posting_index_head", packed(postingHead)],
  ["/rest/v1/rpc/read_posting_signals", packed(jobs.slice(0, 20).map((job, i) =>
    ({ job_id: job.id, scanned_ms: postingHead.published, signals: signal(i) })))],
  ["/rest/v1/posting_snapshot", packed({ payload: { posting: { updated: postingHead.snapshot, checked: 8000, total: jobs.length,
    jobs: Object.fromEntries(jobs.slice(0, 8000).map((job, i) => [job.id, signal(i)])) }, simplify: status, vanshb03: status } })],
  ["/rest/v1/user_top_company_overrides", packed(companies.slice(0, 12).map(company => ({ company })))],
  ["/rest/v1/user_jobs", empty],
]);
const sharedPaths = new Set([...replies.keys()].filter(path => path.includes("head") || path.includes("changes") || path.includes("posting")));
let download, privateDownload, authCalls;
const unexpected = [];
const fixtureFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== project || !replies.has(url.pathname)) {
    unexpected.push(url.origin + url.pathname);
    return new Response(null, { status: 503 });
  }
  if (url.pathname.startsWith("/auth/")) authCalls++;
  if (url.pathname === "/auth/v1/user" && new Headers(init?.headers).get("authorization")?.includes(".forged")) {
    return Response.json({ message: "Invalid JWT", code: "bad_jwt" }, { status: 401 });
  }
  const reply = replies.get(url.pathname);
  download += reply.bytes;
  if (!sharedPaths.has(url.pathname)) privateDownload += reply.bytes;
  return new Response(reply.body, { headers: { "Content-Type": "application/json" } });
};

globalThis.fetch = fixtureFetch;
// Next runs middleware in a separate fetch realm, including in a local production build.
const require = createRequire(import.meta.url);
const edge = require("next/dist/compiled/edge-runtime");
const Runtime = edge.EdgeRuntime;
Object.defineProperty(edge, "EdgeRuntime", { value: class extends Runtime {
  constructor(options) {
    super({ ...options, extend: context => {
      context.fetch = fixtureFetch;
      return options.extend(context);
    } });
  }
} });

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const seconds = Math.floor(now / 1000);
const jwt = (exp, signature = "fixture") => encode({ alg: "HS256", typ: "JWT" }) + "." +
  encode({ sub: viewer.id, exp }) + "." + signature;
const session = exp => ({
  access_token: jwt(exp), refresh_token: "fixture", expires_at: exp, user: viewer,
});
const fixtureCookie = value => "sb-load-check-auth-token=base64-" + encode(value);
const cookie = fixtureCookie(session(seconds + 24 * 3600));
const rotated = { ...session(seconds + 7200), expires_in: 7200 };
replies.set("/auth/v1/token", packed(rotated));
const next = (await import("next")).default;
const app = next({ dev: false, dir, hostname: "localhost", port: 3000, quiet: true });
const setupCPU = process.cpuUsage();
await app.prepare();
const setup = process.cpuUsage(setupCPU);
const handle = app.getRequestHandler();

let requests = 0;
async function request(path, { signedIn = true, sessionCookie = cookie, headers, body, statuses = [200] } = {}) {
  const network = 1 + Math.floor(requests++ / 60) % 250;
  const socket = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  const req = new IncomingMessage(socket);
  Object.assign(req, { method: body ? "POST" : "GET", url: path, headers: {
    host: "localhost:3000", "user-agent": "INTRN local load check", "x-forwarded-for": "192.0.2." + network,
    ...(signedIn ? { cookie: sessionCookie } : {}), ...headers, ...(body ? { "content-type": "application/json", origin: "http://localhost:3000" } : {}),
  } });
  if (body) req.push(body);
  req.push(null);
  req.complete = true;
  req.httpVersion = "1.1";
  req.httpVersionMajor = req.httpVersionMinor = 1;
  const res = new ServerResponse(req);
  res.assignSocket(socket);
  // Capture the rendered bytes directly. Apply gzip outside the measured server CPU.
  const chunks = [];
  const write = (chunk, encoding) => {
    if (chunk != null && typeof chunk !== "function") chunks.push(Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined));
  };
  const end = res.end.bind(res);
  res.write = (chunk, encoding) => { write(chunk, encoding); return true; };
  res.end = (chunk, encoding, callback) => { write(chunk, encoding); return end(chunk, encoding, callback); };
  const done = new Promise(resolveDone => res.once("finish", resolveDone));
  download = privateDownload = authCalls = 0;
  const cpu = process.cpuUsage();
  await handle(req, res);
  await done;
  const elapsed = process.cpuUsage(cpu);
  assert.deepEqual(unexpected, [], "all upstream requests must use fixtures");
  assert(statuses.includes(res.statusCode), `${path} returned ${res.statusCode}: ${Buffer.concat(chunks).toString().slice(0, 160)}`);
  const raw = Buffer.concat(chunks);
  return { cpu: (elapsed.user + elapsed.system) / 1000, raw, bytes: raw.length ? gzipSync(raw).length : 0,
    headers: res.getHeaders(), download, privateDownload, authCalls };
}

const check = "/api/feed/watch?top=1&pay=1&since=" + (now - 30 * MIN);
const routes = { page: "/", search: "/api/feed?q=software", watch: check, generation: "/api/feed/generation" };
const cold = await request(routes[values["cold-kind"]] ?? "/", {
  signedIn: values["cold-kind"] !== "generation",
});
const startup = process.cpuUsage(setupCPU);
if (values["cold-only"] || values["cold-kind"] !== "page") {
  console.log(JSON.stringify({ route: values["cold-kind"], firstRequestMs: cold.cpu, totalMs: (startup.user + startup.system) / 1000 }));
  await app.close();
  process.exit(0);
}
const signedOut = await request("/", { signedIn: false });
assert.equal(signedOut.authCalls, 0);
if (!values.before) {
  assert.equal(cold.authCalls, 1);
  const spoof = encodeURIComponent(JSON.stringify({ id: viewer.id, name: "Injected Viewer", email: viewer.email }));
  const incoming = { "x-intrn-refreshed-viewer": spoof };
  const forged = fixtureCookie({ ...session(seconds + 3600), access_token: jwt(seconds + 3600, "forged") });
  const rejected = await request("/", { sessionCookie: forged, headers: incoming });
  assert.equal(rejected.authCalls, 1);
  assert.match(rejected.raw.toString(), /couldn.t verify your session/);
  // Middleware skips API paths, so an unknown one renders the not-found page without it.
  const missing = await request("/api/missing", { signedIn: false, headers: incoming, statuses: [404] });
  assert.doesNotMatch(missing.raw.toString(), /Injected Viewer/);
  const expired = await request("/", { sessionCookie: fixtureCookie(session(seconds - 60)) });
  assert.equal(expired.authCalls, 2, "one refresh, then one verification");
  assert.ok(expired.headers["set-cookie"], "a refreshed page sends the rotated cookies");
  assert.match(expired.raw.toString(), /Fixture Reader/);
  const expiredWatch = await request(check, { sessionCookie: fixtureCookie(session(seconds - 60)) });
  assert.equal(expiredWatch.authCalls, 1);
  assert.ok(expiredWatch.headers["set-cookie"], "a refreshed watch sends the rotated cookies");
}
const summary = {};
async function sample(kind, path, options) {
  await request(path, options);
  const totals = { cpu: 0, bytes: 0, download: 0, privateDownload: 0, authCalls: 0 };
  for (let i = 0; i < samples; i++) {
    const current = await request(path, options);
    for (const key of Object.keys(totals)) totals[key] += current[key];
  }
  summary[kind] = Object.fromEntries(Object.entries(totals).map(([key, total]) => [key, total / samples]));
}
await sample("page", routes.page);
await sample("search", routes.search);
await sample("watch", routes.watch);
await sample("watchBroad", routes.watch.replace("top=1&pay=1&", ""));
if (!values.before) {
  await sample("generation", routes.generation, { signedIn: false });
  const anonymous = await request(routes.generation, { signedIn: false });
  const signed = await request(routes.generation);
  assert.equal(signed.authCalls, 0);
  assert.deepEqual(signed.raw, anonymous.raw);
  assert.match(String(signed.headers["cache-control"]), /s-maxage=60/);
}

let checkpoint;
if (!values.before) {
  const day = Math.floor(Date.now() / 86_400_000);
  checkpoint = await request(`/api/feed/checkpoint/${day}`, { signedIn: false });
  assert.match(String(checkpoint.headers["cache-control"]), /s-maxage=172800/);
  assert(checkpoint.raw.length < 4_500_000, "Vercel refuses larger responses");
  await request(`/api/feed/checkpoint/${day}?x=1`, { signedIn: false, statuses: [404] });
}

const markup = cold.raw.toString();
const assets = [...new Set([...markup.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)].map(match => match[1]))];
const assetBytes = (await Promise.all(assets.map(async asset => gzipSync(await readFile(resolve(dir, ".next", asset.slice(7)))).length)))
  .reduce((sum, bytes) => sum + bytes, 0);
const icons = [...new Set([...markup.matchAll(/src="(\/(?:company-icons|companies)\/[^"]+\.png)"/g)].map(match => match[1]))];
assert(icons.length > 0, "fixture renders company icons");
const icon = await request(icons[0], { signedIn: false });
const staticAsset = await request(assets[0], { signedIn: false });
assert.match(String(staticAsset.headers["cache-control"]), /max-age=31536000.*immutable/);
const iconBytes = (await Promise.all([...new Set(Object.values(domains))].map(async domain =>
  (await stat(resolve(dir, "public/companies", domain + ".png")).catch(() => null))?.size ?? 0)))
  .reduce((total, bytes) => total + bytes, 0);
assert.match(String(icon.headers["cache-control"]), values.before ? /max-age=0/ : /max-age=31536000/);
console.log(`22,750 synthetic jobs • ${people} daily readers • ${samples} warm samples per request`);
console.log(`Next preparation ${((setup.user + setup.system) / 1000).toFixed(1)} ms CPU. First page ${cold.cpu.toFixed(1)} ms CPU, ${(cold.bytes / 1000).toFixed(1)} KB gzip. ${assets.length} fixed JS/CSS/font URLs and ${icons.length} icon URLs in HTML.`);
console.table(summary);

const views = people * 10 * 30, searches = views * 0.3;
// Treat searches as additional to the ten views. Allow every marker to report
// a change by default, with every reader watching a personal companies/pay search.
const polls = people * 30 * (values.before ? 96 : 60);
const watches = values.before ? polls : Math.min(polls, people * 30 * integer("changes-per-day"));
const misses = values.before ? 0 : Math.min(polls, integer("cdn-misses"));
const coldStarts = Math.min(views, integer("cold-starts"));
const coldExtra = (setup.user + setup.system) / 1000 + Math.max(0, cold.cpu - summary.page.cpu);
const traffic = { page: views, search: searches, watch: watches, generation: misses };
const sum = key => Object.entries(traffic).reduce((total, [name, count]) => {
  const sample = summary[name]?.[key] ?? 0;
  return total + (name === "watch" ? Math.max(sample, summary.watchBroad[key]) : sample) * count;
}, 0);
const deployments = integer("deployments");
const fixedRequests = people * deployments * assets.length;
const iconRevisions = integer("icon-revisions");
const uniqueIcons = new Set(Object.values(domains)).size;
const iconRequests = values.before ? icons.length * views : people * iconRevisions * uniqueIcons;
// A 304 still consumes a CDN request and some bytes. All icon cache misses are
// charged here as origin traffic even though the CDN can also reuse the file.
const firstIconRequests = people * iconRevisions * uniqueIcons;
const iconTransfer = people * iconRevisions * iconBytes + (values.before ? Math.max(0, iconRequests - firstIconRequests) * 300 : 0);
const invocations = Object.values(traffic).reduce((a, b) => a + b, 0);
const middleware = values.before ? views + searches : views;
// Public cache budget from the previous versioned-feed workload. It includes 30 checkpoints,
// 60 full posting snapshots, 4,300 warm deltas, 2,500 distinct cold catch-ups and 17,280 head reads.
const publicMB = integer("public-mb");

let refreshCPU = 0;
const refreshSamples = Math.min(samples, 12);
try {
  for (let i = 1; i <= refreshSamples; i++) {
    const at = now + i * 6 * MIN;
    simulatedNow = at;
    const nextHead = { version: head.version + i, updatedAt: at };
    replies.set("/rest/v1/rpc/feed_change_head", packed(nextHead));
    replies.set("/rest/v1/rpc/read_feed_changes", packed({ ...nextHead, removed: [],
      jobs: jobs.slice(0, 12).map(job => ({ ...job, last_seen: new Date(at).toISOString() })) }));
    const refreshed = await request(routes.search);
    assert.equal(JSON.parse(refreshed.raw.toString()).updatedAt, at, "the measured request must apply the new feed delta");
    refreshCPU += refreshed.cpu;
  }
} finally {
  simulatedNow = undefined;
}
const refreshExtra = Math.max(0, refreshCPU / refreshSamples - summary.search.cpu);
const warmCPU = sum("cpu") + integer("refreshes") * refreshExtra;
const results = {
  "Active CPU hours (3×)": [3 * (warmCPU + coldStarts * coldExtra) / 3_600_000, 2],
  "Function invocations": [invocations + middleware, 500_000],
  // Units of 8 KB from the Data Cache. A start reads the pay snapshot, new-job signals, version markers and the
  // day's changes; a running server reads a little every five minutes, on up to three servers at once.
  "Cache read units": [coldStarts * integer("start-units") + 3 * 8640 * integer("check-units"), 500_000],
  "CDN requests": [(values.before ? 0 : coldStarts) + invocations - misses + (values.before ? 0 : polls) + fixedRequests + iconRequests, 500_000],
  "Origin transfer GB": [(sum("bytes") + people * deployments * assetBytes + iconTransfer) / 1e9, 5],
  "Supabase downloads GB": [(sum("privateDownload") + publicMB * 1e6) / 1e9, 0.6],
};
const coldHeadroom = Math.floor((2 * 3_600_000 / 3 - warmCPU) / Math.max(1, coldExtra));
if (checkpoint) console.log(`A starting server reads the job list from the CDN: ${(checkpoint.raw.length / 1000).toFixed(0)} KB, made in ${checkpoint.cpu.toFixed(0)} ms CPU once a day.`);
console.log(`Publication refresh adds ${refreshExtra.toFixed(1)} ms CPU across ${integer("refreshes")} modeled warm reloads.`);
console.log(`CPU budget covers up to ${Math.max(0, coldHeadroom).toLocaleString()} first-page-equivalent cold starts at these warm rates.`);
console.log(`Monthly projection • ${coldStarts} cold starts • ${misses} generation misses • ${deployments} deployments • ${publicMB} MB public Supabase baseline`);
console.table(Object.fromEntries(Object.entries(results).map(([name, [estimate, target]]) =>
  [name, { estimate: Number(estimate.toFixed(3)), target, within: estimate < target }])));
await app.close();
