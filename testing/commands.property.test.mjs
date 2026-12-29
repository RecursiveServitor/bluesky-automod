import assert from 'node:assert/strict';
import test from 'node:test';
import * as fc from 'fast-check';
import { check } from './property.mjs';
import { fixture, target } from './fixture.mjs';

// One subject maximizes collisions between independent sources of writes.
// Model remote presence separately from what the client knows. Use opaque run
// IDs from command results, never ledger entries to predict the next state.
const policy = { rules: [{ name: 'Active', subjects: [target] }] };
const eligible = m => !m.held && !m.present;
const operations = {
  edit: [() => true, async (m, f) => {
    m.active = !m.active;
    await f.command(['rules', 'activate', '-'], m.active ? policy : { rules: [] });
    // Removing the active subject withdraws it. Adding it keeps the original approval.
    if (!m.active) m.batch = undefined;
  }],
  queue: [m => eligible(m) && !m.batch, async (m, f) => {
    const id = await f.preview();
    const { runId } = await f.run('rules', 'queue', id);
    m.batch = { id, runId };
  }],
  discard: [m => !!m.batch, async (m, f) => {
    await f.run('rules', 'discard', m.batch.id);
    m.batch = undefined;
  }],
  retry: [m => !!m.batch, async (m, f) => {
    await f.run('rules', 'once', m.batch.id);
    confirm(m);
    if (eligible(m) && !m.batch.done) create(m, 'once', m.batch.runId);
    m.batch = undefined;
  }],
  recover: [m => !!m.batch, async (m, f) => {
    await f.run('recover');
    if (m.paused || m.batch.delayed) return;
    confirm(m);
    if (eligible(m) && !m.batch.done) create(m, 'once', m.batch.runId);
    m.batch = undefined;
  }],
  pause: [() => true, async (m, f) => {
    m.paused = !m.paused;
    await f.run(m.paused ? 'pause' : 'unpause');
  }],
  submit: [m => !m.paused, async (m, f) => {
    const receipt = await f.command(['submit', '-'], { dids: [target] });
    confirm(m);
    assert.deepEqual([receipt.created, receipt.alreadyBlocked, receipt.held],
      [Number(eligible(m)), Number(m.present), Number(m.held)]);
    if (eligible(m)) create(m, 'submit', receipt.runId);
  }],
  release: [m => !!m.owner, async (m, f) => {
    await f.run('release', target);
    release(m);
  }],
  resume: [m => m.held, async (m, f) => {
    await f.run('resume', target);
    m.held = false;
  }],
  undo: [m => !!m.owner, async (m, f) => {
    await f.run('undo', m.owner.run);
    if (m.owner.run === m.batch?.runId) m.batch = undefined;
    release(m);
  }],
  tick: [() => true, async (m, f) => {
    await f.command(['tick'], undefined, { recoverOnTick: false });
    if (m.paused) return;
    confirm(m);
    if (m.active && eligible(m) && (!m.batch || m.batch.done)) create(m, 'tick', (await f.run('history')).lastRun.id);
  }],
  prune: [() => true, async (m, f) => {
    await f.run('apply', '--prune');
    confirm(m);
    if (m.active && eligible(m)) create(m, 'apply', (await f.run('history')).lastRun.id);
    if (!m.active && m.present && m.owner.kind !== 'submit') {
      m.present = false;
      m.owner = undefined;
      m.writes++;
    }
  }],
};

function confirm(m) {
  if (!m.present) return;
  if (m.owner.run === m.batch?.runId) m.batch.done = true;
  m.inFlight = false;
}
function create(m, kind, run) {
  m.owner = { kind, run };
  m.present = true;
  m.inFlight = false;
  m.writes++;
}
function release(m) {
  confirm(m);
  if (m.present) m.writes++;
  m.present = m.inFlight = false;
  m.held = true;
  m.owner = undefined;
}

for (const phase of ['before', 'after']) {
  operations[phase] = [m => !!m.batch && !m.batch.done && eligible(m), async (m, f) => {
    f.repo.fault = { number: f.repo.writes, phase };
    await assert.rejects(f.run('rules', 'once', m.batch.id), /Interrupted write/);
    f.repo.fault = undefined;
    m.owner = { run: m.batch.runId, kind: 'once' };
    m.present = phase === 'after';
    m.inFlight = true;
    m.batch.delayed = true;
    m.writes++;
  }];
}

function step(name) {
  const [check, perform] = operations[name];
  return { check, toString: () => name, async run(m, f) {
    await perform(m, f);
    const history = await f.run('history');
    const [entry] = history.entries;
    assert.equal(f.repo.writes, m.writes, name + ' write attempts');
    assert.equal(f.repo.snapshot().subjects.has(target), m.present, name + ' remote block');
    assert.equal(history.paused, m.paused);
    assert.equal(entry?.kind, m.held ? 'held' : m.inFlight ? 'creating' : m.present ? 'owned' : undefined);
    assert.equal(entry?.provenance?.run, m.owner?.run);
    assert.equal(entry?.provenance?.kind, m.owner?.kind);
    assert.deepEqual(history.interruptedBatches.map(job => job.runId), m.batch ? [m.batch.runId] : []);
  } };
}

test('SQLite commands agree with an independent ownership model across interrupted and unrelated runs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const commands = fc.commands(Object.keys(operations).map(name => fc.constant(step(name))), {
    maxCommands: 45, size: 'large', replayPath: process.env.FC_REPLAY_PATH,
  });
  await check(fc.asyncProperty(fc.boolean(), fc.constantFrom('before', 'after'), commands, async (active, phase, sequence) => {
    const real = fixture();
    const model = { paused: false, active: false, held: false, present: false, writes: 0 };
    try {
      // Always start at the failure boundary. Shrinking retains a meaningful
      // interrupted run while removing unrelated commands from the suffix.
      if (active) await step('edit').run(model, real);
      await step('queue').run(model, real);
      await step(phase).run(model, real);
      await fc.asyncModelRun(() => ({ model, real }), sequence);
    } finally {
      real.close();
    }
  }), 120);
});
