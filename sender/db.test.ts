import { strict as assert } from "node:assert";
import { test } from "node:test";
import { unpackCandidates } from "./db.ts";

test("decodes the projected claim indexes and top flags, preserving their order", () => {
  const numbers = [0, 3, 1001, 2, 45_498];
  const bytes = Buffer.alloc(numbers.length * 4);
  numbers.forEach((value, i) => bytes.writeInt32BE(value, i * 4));
  assert.deepEqual(unpackCandidates(bytes.toString("base64")), [
    { job: 0, top: false }, { job: 1, top: true }, { job: 500, top: true },
    { job: 1, top: false }, { job: 22_749, top: false },
  ]);
  assert.deepEqual(unpackCandidates(""), []);
  assert.throws(() => unpackCandidates("AA=="), /invalid_claim/);
});
