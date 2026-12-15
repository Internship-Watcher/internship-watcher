import test from 'node:test';
import assert from 'node:assert/strict';
import { createSnapshotCache } from './snapshot-cache.ts';

test('caches successful reads for 5 minutes', async () => {
  let t = 0, calls = 0;
  const get = createSnapshotCache(async () => `v${++calls}`, () => t);
  assert.equal(await get(), 'v1');
  t = 299_999;
  assert.equal(await get(), 'v1');
  assert.equal(calls, 1);
  t = 300_000;
  assert.equal(await get(), 'v2');
  assert.equal(calls, 2);
});

test('coalesces concurrent reads', async () => {
  let calls = 0, resolve!: (v: string) => void;
  const get = createSnapshotCache(() => { calls++; return new Promise<string>((r) => { resolve = r; }); }, () => 0);
  const [p1, p2] = [get(), get()];
  assert.equal(calls, 1);
  resolve('ok');
  assert.deepEqual(await Promise.all([p1, p2]), ['ok', 'ok']);
});

test('cold failure returns null, backs off 30s, and retries', async () => {
  let t = 0, calls = 0;
  const get = createSnapshotCache(async () => {
    if (++calls === 1) throw new Error('down');
    return 'ok';
  }, () => t);
  assert.equal(await get(), null);
  t = 29_999;
  assert.equal(await get(), null);
  assert.equal(calls, 1);
  t = 30_000;
  assert.equal(await get(), 'ok');
  assert.equal(calls, 2);
});

test('warm error returns prior value, backs off 30s, and retries', async () => {
  let t = 0, calls = 0;
  const get = createSnapshotCache(async () => {
    if (++calls === 2) throw new Error('blip');
    return `v${calls}`;
  }, () => t);
  assert.equal(await get(), 'v1');
  t = 300_000;
  assert.equal(await get(), 'v1');
  t = 329_999;
  assert.equal(await get(), 'v1');
  assert.equal(calls, 2);
  t = 330_000;
  assert.equal(await get(), 'v3');
  assert.equal(calls, 3);
});

test('a later failure keeps serving the last good snapshot', async () => {
  let t = 0, calls = 0;
  const get = createSnapshotCache(async () => {
    if (++calls === 2) throw new Error('supabase timeout');
    return `v${calls}`;
  }, () => t);
  assert.equal(await get(), 'v1');
  t = 300_000;
  assert.equal(await get(), 'v1');
  t = 329_999;
  assert.equal(await get(), 'v1');
  assert.equal(calls, 2);
});
