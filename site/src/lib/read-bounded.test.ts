import { test } from "node:test";
import assert from "node:assert/strict";
import { readBounded } from "./read-bounded.ts";

const post = (body?: BodyInit, headers = {}) => new Request("https://intrn.test/api", { method: "POST", body, headers, duplex: "half" } as RequestInit);

test("a body within the limit is returned whole, and a missing one is empty", async () => {
  assert.equal(await readBounded(post("é".repeat(4)), 8), "é".repeat(4));
  assert.equal(await readBounded(post(), 8), "");
});

test("a body over the limit is refused, by its declared size or while streaming", async () => {
  assert.equal(await readBounded(post("ok", { "content-length": "9" }), 8), null);
  // No content-length: a streamed body is cut off at the limit instead of being buffered whole.
  const chunk = new Uint8Array(1024);
  let sent = 0;
  const stream = new ReadableStream({ pull(controller) { if (sent++ < 1000) controller.enqueue(chunk); else controller.close(); } });
  assert.equal(await readBounded(post(stream), 2048), null);
  assert.ok(sent < 20, `read ${sent} chunks`);
});
