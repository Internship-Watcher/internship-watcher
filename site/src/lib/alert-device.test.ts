import { test } from "node:test";
import assert from "node:assert/strict";
import { replaceDevice, type DeviceDeps } from "./alert-device.ts";
import { endpointHash } from "./push.ts";

const request = (body: unknown, origin = "https://intrn.test") => new Request("https://intrn.test/api/alerts/device", {
  method: "POST", headers: { origin, host: "intrn.test" }, body: typeof body === "string" ? body : JSON.stringify(body),
});
const change = { oldEndpoint: "https://old", endpoint: "https://new", p256dh: "p", auth: "a" };

async function deps(signedIn = true, fail = false) {
  const calls: [string, unknown][] = [];
  const hash = await endpointHash("https://old");
  const value: DeviceDeps = {
    signedIn: async () => signedIn,
    db: { rpc: async (name, args) => {
      calls.push([name, args]);
      return { data: { channels: [], devices: [{ id: "old-id", label: "iPhone", endpointHash: hash }] }, error: fail ? { message: "x" } : null };
    } },
  };
  return { value, calls };
}

test("only a signed-in request from this site can replace a phone", async () => {
  const { value, calls } = await deps();
  assert.equal((await replaceDevice(request(change, "https://evil.test"), value)).status, 403);
  assert.equal((await replaceDevice(request("nope"), value)).status, 400);
  assert.equal((await replaceDevice(request({ ...change, auth: 1 }), value)).status, 400);
  assert.equal((await replaceDevice(request("x".repeat(9000)), value)).status, 413);
  assert.equal((await replaceDevice(request(change), (await deps(false)).value)).status, 401);
  assert.deepEqual(calls, []);
});

test("the new address replaces the person's own old one and keeps its name", async () => {
  const { value, calls } = await deps();
  assert.equal((await replaceDevice(request(change), value)).status, 204);
  assert.deepEqual(calls.slice(1), [
    ["add_alert_device", { p_endpoint: "https://new", p_p256dh: "p", p_auth: "a", p_label: "iPhone" }],
    ["remove_alert_device", { p_id: "old-id" }],
  ]);
});

test("an old address they don't have adds nothing, and database errors are reported", async () => {
  const unknown = await deps();
  assert.equal((await replaceDevice(request({ ...change, oldEndpoint: "https://other" }), unknown.value)).status, 204);
  assert.equal(unknown.calls.length, 1);
  assert.equal((await replaceDevice(request(change), (await deps(true, true)).value)).status, 502);
});
