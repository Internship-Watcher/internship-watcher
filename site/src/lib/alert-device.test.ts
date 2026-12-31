import { test } from "node:test";
import assert from "node:assert/strict";
import { replaceDevice, type DeviceDeps } from "./alert-device.ts";
import { endpointHash } from "./push.ts";

const request = (body: unknown, origin = "https://intrn.test") => new Request("https://intrn.test/api/alerts/device", {
  method: "POST", headers: { origin, host: "intrn.test" }, body: typeof body === "string" ? body : JSON.stringify(body),
});
const change = { oldEndpoint: "https://old", endpoint: "https://new", p256dh: "p", auth: "a" };

function deps(userId: string | null = "user-1", fail = false) {
  const calls: [string, unknown][] = [];
  const value: DeviceDeps = {
    userId: async () => userId,
    db: { rpc: async (name, args) => {
      calls.push([name, args]);
      return { data: true, error: fail ? { message: "x" } : null };
    } },
  };
  return { value, calls };
}

test("only a signed-in request from this site can replace a phone", async () => {
  const { value, calls } = deps();
  assert.equal((await replaceDevice(request(change, "https://evil.test"), value)).status, 403);
  assert.equal((await replaceDevice(request("nope"), value)).status, 400);
  assert.equal((await replaceDevice(request({ ...change, auth: 1 }), value)).status, 400);
  assert.equal((await replaceDevice(request("x".repeat(9000)), value)).status, 413);
  assert.equal((await replaceDevice(request(change), deps(null).value)).status, 401);
  assert.deepEqual(calls, []);
});

test("the address is swapped in one call, for the verified account", async () => {
  const { value, calls } = deps();
  assert.equal((await replaceDevice(request({ ...change, userId: "someone-else" }), value)).status, 204);
  assert.deepEqual(calls, [["replace_alert_device", {
    p_user: "user-1", p_old_hash: await endpointHash("https://old"), p_endpoint: "https://new", p_p256dh: "p", p_auth: "a",
  }]]);
});

test("database errors are reported", async () => {
  assert.equal((await replaceDevice(request(change), deps("user-1", true).value)).status, 502);
});
