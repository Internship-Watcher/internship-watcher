// One run of the real sender against the test database. Only Discord and the push service are fake.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { runTick } from "../sender/core.ts";
import { makeDatabase } from "../sender/db.ts";
import { makeDiscord } from "../sender/discord.ts";
import { makePush } from "../sender/push.ts";

const connect = createRequire(new URL("../sender/run.ts", import.meta.url))("postgres");
const url = process.env.TEST_DATABASE_URL;
const options = { max: 1, prepare: false, fetch_types: false, onnotice: () => {} };
const sql = connect(url, { ...options, connection: { role: "alert_sender" } });
const admin = connect(url, options);
const requests: object[] = [];

const service = async (target: string | URL | Request, init?: RequestInit) => {
  const states = await admin`select state from public.alert_deliveries where state in ('queued', 'sending') order by id`;
  requests.push({ url: String(target), body: JSON.parse(String(init?.body)), states: states.map((row: { state: string }) => row.state) });
  return Response.json({ id: "555" });
};

let summary: object = {};
await runTick({
  db: makeDatabase(sql), worker: randomUUID(), site: "https://example.test",
  discord: makeDiscord("fake", { fetch: service }),
  push: makePush((_, payload) => ({ method: "POST", headers: {}, body: payload }), service),
  log: value => { summary = value; },
});
await Promise.all([sql.end(), admin.end()]);
console.log(JSON.stringify({ summary, requests }));
