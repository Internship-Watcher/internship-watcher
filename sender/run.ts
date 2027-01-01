import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { makeDatabase, type Sql } from "./db.ts";
import { makeDiscord } from "./discord.ts";
import { makePush, validPhoneKeys, type PushRequest } from "./push.ts";

const require = createRequire(import.meta.url);
const env = process.env;
const log = (summary: object) => console.log(JSON.stringify(summary));

function siteOrigin(value: string | undefined): string | undefined {
  try {
    const url = new URL(value ?? "");
    if (url.protocol === "https:" && !url.username && !url.password && url.origin.length <= 200) return url.origin;
  } catch {
    return undefined;
  }
}

async function main() {
  if (env.ALERTS_ENABLED !== "true") {
    log({ disabled: true });
    return;
  }
  if (env.DRY_RUN !== "false") {
    log({ dryRun: true });
    return;
  }
  const site = siteOrigin(env.SITE_URL);
  const databaseUrl = env.ALERT_DATABASE_URL;
  const discord = env.DISCORD_BOT_TOKEN ? makeDiscord(env.DISCORD_BOT_TOKEN) : undefined;
  const publicKey = env.VAPID_PUBLIC_KEY, privateKey = env.VAPID_PRIVATE_KEY, subject = env.VAPID_SUBJECT;
  const phoneReady = validPhoneKeys(publicKey, privateKey, subject);
  // Wrong or half-set keys still run, so the owners hear about it.
  const problem = !phoneReady && (publicKey || privateKey || subject) ? "phone_key_invalid" as const : undefined;
  if (!site || !databaseUrl || (!discord && !phoneReady && !problem)) {
    log({ disabled: true });
    return;
  }

  let push;
  if (phoneReady && publicKey && privateKey && subject) {
    type VapidOptions = Parameters<PushRequest>[2] & {
      vapidDetails: { publicKey: string; privateKey: string; subject: string };
    };
    const webPush: {
      generateRequestDetails: (subscription: Parameters<PushRequest>[0], payload: string, options: VapidOptions) => ReturnType<PushRequest>;
    } = require("web-push");
    push = makePush((subscription, payload, options) => {
      const vapidDetails = { publicKey, privateKey, subject };
      return webPush.generateRequestDetails(subscription, payload, { ...options, vapidDetails });
    });
  }

  const { runTick } = await import("./core.ts");
  type DatabaseOptions = {
    max: number;
    prepare: boolean;
    fetch_types: boolean;
    connect_timeout: number;
    connection: { statement_timeout: string; lock_timeout: string };
    onnotice: () => void;
  };
  const postgres: (url: string, options: DatabaseOptions) => Sql = require("postgres");
  const sql = postgres(databaseUrl, {
    max: 1, prepare: false, fetch_types: false, connect_timeout: 10,
    connection: { statement_timeout: "20000", lock_timeout: "3000" }, onnotice: () => {},
  });
  try {
    await runTick({ db: makeDatabase(sql), worker: randomUUID(), site, discord, push, buttons: env.DISCORD_BUTTONS === "true", problem, log });
  } finally {
    await sql.end({ timeout: 2 });
  }
}

try {
  await main();
} catch {
  log({ error: "sender_failed" });
  process.exitCode = 1;
}
