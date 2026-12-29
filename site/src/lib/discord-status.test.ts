import { test } from "node:test";
import assert from "node:assert/strict";
import { extractDiscordStatus } from "./discord-status.ts";

test("an unlinked Discord identity stays disconnected even with a stored profile ID", () => {
  const staleProfile = { discord_user_id: "123", identities: [{ provider: "google" }] };
  assert.deepEqual(extractDiscordStatus(staleProfile), { connected: false, label: "" });
});

test("a current Discord identity supplies its label even without a stored profile ID", () => {
  assert.deepEqual(extractDiscordStatus({
    identities: [{ provider: "discord", identity_data: { user_name: " @sai " } }],
  }), { connected: true, label: "Connected as @sai" });
  assert.deepEqual(extractDiscordStatus({ identities: [{ provider: "discord" }] }), {
    connected: true, label: "Connected",
  });
});
