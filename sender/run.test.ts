import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("the executable can run dry or disabled without secrets or installed adapters", () => {
  for (const [flag, expected] of [["true", { dryRun: true }], ["false", { disabled: true }]] as const) {
    const result = spawnSync(process.execPath, [new URL("./run.ts", import.meta.url).pathname], {
      env: { DRY_RUN: flag, ALERTS_ENABLED: "true" }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected);
    assert.equal(result.stderr, "");
  }
});
