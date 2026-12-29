import { test } from "node:test";
import assert from "node:assert/strict";
import { extractDiscordStatus, findDiscordUnlink } from "./discord-status.ts";

test("Discord can only be disconnected when Google can still sign the person in", () => {
  const discord = { provider: "discord" };
  assert.deepEqual(findDiscordUnlink([discord]), { identity: discord, soleSignIn: true });
  // The site has no email sign-in, so an email identity is no way back in.
  assert.equal(findDiscordUnlink([discord, { provider: "email" }]).soleSignIn, true);
  assert.deepEqual(findDiscordUnlink([{ provider: "google" }, discord]), { identity: discord, soleSignIn: false });
  assert.deepEqual(findDiscordUnlink([{ provider: "google" }]), { identity: null, soleSignIn: false });
});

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
