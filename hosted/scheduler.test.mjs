import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { startScheduler } from './scheduler.mjs';

test('startup, recurring recovery and overlapping scheduling passes drain at shutdown', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  const slow = Promise.withResolvers();
  const checks = [], recoveries = [];
  const stop = startScheduler({
    async recover() {
      recoveries.push(Date.now());
      if (recoveries.length === 2) await slow.promise;
    },
    async tick(cadence, scheduledAt) {
      assert.equal(cadence, 7000);
      assert.equal(scheduledAt, 100000 + (checks.length + 1) * cadence);
      checks.push(scheduledAt);
      await slow.promise;
    },
  }, 7);
  assert.deepEqual(recoveries, [100000]);
  for (const ms of [4999, 1, 2000, 3000, 4000, 1000]) t.mock.timers.tick(ms);
  assert.deepEqual(recoveries, [100000, 105000, 110000, 115000]);
  assert.deepEqual(checks, [107000, 114000]);
  let stopped = false;
  const draining = stop().then(() => { stopped = true; });
  await setImmediate();
  assert.equal(stopped, false);
  slow.resolve();
  await draining;
  t.mock.timers.tick(15000);
  assert.equal(checks.length, 2);
  assert.equal(recoveries.length, 4);
});
