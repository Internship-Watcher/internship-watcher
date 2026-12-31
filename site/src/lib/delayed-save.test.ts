import assert from "node:assert/strict";
import { test } from "node:test";
import { delayedSave } from "./delayed-save.ts";

test("only the newest edit is saved, once, after the pause", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const saved: string[] = [];
  const saves = delayedSave(800);
  saves.schedule(async () => { saved.push("first"); });
  context.mock.timers.tick(700);
  saves.schedule(async () => { saved.push("second"); });
  context.mock.timers.tick(799);
  assert.deepEqual(saved, []);
  context.mock.timers.tick(1);
  assert.deepEqual(saved, ["second"]);
  context.mock.timers.tick(5000);
  assert.deepEqual(saved, ["second"]);
});

test("leaving the page saves the waiting edit right away, and only once", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const saved: string[] = [];
  const saves = delayedSave(800);
  await saves.flush();
  saves.schedule(async () => { saved.push("edit"); });
  await saves.flush();
  assert.deepEqual(saved, ["edit"]);
  await saves.flush();
  context.mock.timers.tick(5000);
  assert.deepEqual(saved, ["edit"]);
});

test("a cancelled save never runs, even when the page is left", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const saved: string[] = [];
  const saves = delayedSave(800);
  assert.equal(saves.cancel(), false);
  saves.schedule(async () => { saved.push("edit"); });
  assert.equal(saves.cancel(), true, "deleting an account pauses saves, and resumes them if it fails");
  await saves.flush();
  context.mock.timers.tick(5000);
  assert.deepEqual(saved, []);
});
