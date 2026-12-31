import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, target } from './fixture.mjs';

for (const phase of ['before', 'after']) {
  test('an offline Undo prevents replay ' + phase + ' the remote write', async t => {
    const { repo, run, preview, command } = fixture(t);
    await command(['rules', 'activate', '-'], { rules: [{ name: 'One', subjects: [target] }] });
    const { runId } = await run('rules', 'queue', await preview());
    repo.fault = { number: 0, phase };
    await run('recover');
    const snapshot = repo.snapshot.bind(repo);
    repo.snapshot = () => { throw new Error('Offline'); };
    await assert.rejects(run('undo', runId), /Offline/);
    repo.snapshot = snapshot;
    await run('tick');
    await run('apply');
    assert.equal(repo.writes, 1, 'replayed a cancelled create');
    assert.equal(repo.durable.pendingUndos[0].runId, runId);
    assert.equal((await run('history')).interruptedBatches.length, 0);
    await run('undo', runId);
    await run('tick');
    assert.equal(repo.records.size, 0);
    assert.equal(repo.durable.entries[target].kind, 'held');
    assert.equal(repo.writes, phase === 'before' ? 1 : 2);
  });

  test('Release survives recovery after interruption ' + phase + ' the remote write', async t => {
    const { repo, run, preview, makeDue } = fixture(t);
    const id = await preview();
    await run('rules', 'queue', id);
    repo.fault = { number: 0, phase };
    await run('recover');
    assert.equal(repo.records.size, phase === 'before' ? 0 : 1);
    assert.equal((await run('history')).interruptedBatches.length, 1);
    repo.fault = undefined;
    await run('release', target);
    const attempts = repo.writes;
    makeDue(id);
    await run('recover');
    assert.equal(repo.writes, attempts, 'recovery attempted another write after Release');
    assert.equal(repo.snapshot().subjects.has(target), false);
    assert.equal(repo.durable.entries[target]?.kind, 'held');
  });
}

async function submitAfterDiscard(t) {
  const { repo, run, command, preview } = fixture(t);
  const id = await preview();
  repo.fault = { number: 0, phase: 'before' };
  await assert.rejects(run('rules', 'once', id), /Interrupted write/);
  const first = (await run('history')).lastRun.id;
  await run('rules', 'discard', id);
  assert.equal(repo.records.size, 0);
  repo.fault = undefined;
  const receipt = await command(['submit', '-'], { dids: [target], requestId: 'independent' });
  assert.notEqual(first, receipt.runId);
  assert.equal(repo.snapshot().subjects.has(target), true);
  return { repo, run, receipt, first };
}

test('the daemon receives credit for the block it created after a discarded run', async t => {
  const { repo, receipt } = await submitAfterDiscard(t);
  assert.equal(receipt.created, 1);
  assert.equal(repo.durable.entries[target].provenance.run, receipt.runId);
  assert.equal(repo.durable.entries[target].provenance.kind, 'submit');
});

test('pruning preserves an independent submission after a discarded run', async t => {
  const { repo, run } = await submitAfterDiscard(t);
  await run('apply', '--prune');
  assert.equal(repo.snapshot().subjects.has(target), true);
});

test('undo of a discarded run cannot remove a subsequent independent block', async t => {
  const { repo, run, first } = await submitAfterDiscard(t);
  try {
    await run('undo', first);
  } catch (error) {
    // Rejecting undo for an empty run also preserves the new owner's block.
    assert.match(error.message, /no recorded block creates/);
  }
  assert.equal(repo.snapshot().subjects.has(target), true);
});

for (const mode of ['standalone', 'hosted']) {
  test(mode + ' tick respects Retry-After for the same imported subject', async t => {
    const { repo, run, command } = fixture(t);
    const creator = 'did:plc:other';
    const uri = 'at://' + creator + '/app.bsky.graph.list/t1';
    repo.readFetch = async () => Response.json({
      list: { uri, creator: { did: creator }, purpose: 'app.bsky.graph.defs#modlist',
        name: 'Test', listItemCount: 1 },
      items: [{ uri: 'at://' + creator + '/app.bsky.graph.listitem/s1', subject: { did: target } }],
    });
    await run('imports', 'snapshot', uri);
    const create = repo.create.bind(repo);
    let attempts = 0;
    repo.create = async (...args) => {
      if (++attempts === 1) {
        throw Object.assign(new Error('Rate limited'), { httpStatus: 429, retryAfter: 7200 });
      }
      return create(...args);
    };
    if (mode === 'hosted') {
      await run('recover');
      await command(['tick'], undefined, { recoverOnTick: false });
    } else {
      await run('tick');
    }
    const [pending] = (await run('history')).interruptedBatches;
    assert.ok(Date.parse(pending.retryAt) > Date.now() + 7100 * 1000);
    assert.equal(attempts, 1, 'scheduled policy evaluation bypassed the saved delay');
    assert.equal(repo.records.size, 0);
  });
}

test('late arrival after Release is removed only for an exact match and never during add-only submission', async t => {
  for (const exact of [true, false]) {
    const { run, command, repo } = fixture(t);
    repo.fault = { number: 0, phase: 'before' };
    await assert.rejects(command(['submit', '-'], { dids: [target] }), /Interrupted write/);
    const { key, createdAt } = repo.durable.entries[target];
    await run('release', target);
    assert.equal(repo.durable.entries[target].kind, 'held');
    if (exact) repo.put(key, target, createdAt, 'tool');
    else repo.foreign(target, key);
    assert.equal((await command(['submit', '-'], { dids: [target] })).held, 1);
    assert.equal(repo.records.size, 1);
    await run('tick');
    await run('tick');
    assert.equal(repo.records.size, exact ? 0 : 1);
    const events = (await run('history')).events;
    assert.equal(events.filter(event => event.action === 'released').length, exact ? 1 : 0);
    assert.equal(repo.durable.entries[target].kind, 'held');
  }
});

test('a late first create wins the commit race against an independent submission', async t => {
  const { run, command, repo, preview } = fixture(t);
  const id = await preview();
  repo.fault = { number: 0, phase: 'before' };
  await assert.rejects(run('rules', 'once', id), /Interrupted write/);
  const intent = repo.durable.entries[target];
  repo.beforeWrite = () => repo.put(intent.key, target, intent.createdAt, 'tool');
  const submit = () => command(['submit', '-'], { dids: [target], requestId: 'independent' });
  await assert.rejects(submit(), /InvalidSwap/);
  assert.equal((await submit()).alreadyBlocked, 1);
  assert.equal(repo.durable.entries[target].provenance.run, intent.provenance.run);
  assert.equal(repo.records.size, 1);
});

test('undo preserves a block shared by two lists present in the same original run', async t => {
  const { run, command, repo } = fixture(t);
  const lists = ['Oak', 'Elm'].map(name => ({ name, subjects: [target] }));
  await command(['rules', 'activate', '-'], { rules: [], lists });
  await run('apply');
  const { provenance } = repo.durable.entries[target];
  assert.equal(provenance.evidence.length, 2);
  await run('undo', provenance.run);
  assert.equal(repo.records.size, 1);
});

test('automatic checks skip disabled mirrors while explicit sync still refreshes them', async t => {
  const { run, repo } = fixture(t);
  const creator = 'did:plc:other';
  const uri = 'at://' + creator + '/app.bsky.graph.list/t1';
  let reads = 0;
  repo.readFetch = async () => {
    reads++;
    return Response.json({ list: { uri, creator: { did: creator }, purpose: 'app.bsky.graph.defs#modlist',
      name: 'Test', listItemCount: 0 }, items: [] });
  };
  await run('imports', 'mirror', 'disabled', uri);
  const initial = reads;
  assert.ok(initial > 0);
  await run('tick');
  assert.equal(reads, initial);
  await run('imports', 'sync');
  assert.ok(reads > initial);
});

test('overlapping batches respect a shared retry deadline without stalling unrelated candidates', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { run, preview, repo } = fixture(t);
  const unrelated = 'did:plc:other';
  const first = await run('rules', 'queue', await preview());
  await run('rules', 'queue', await preview({ rules: [{ name: 'Two', subjects: [target, unrelated] }] }));
  const create = repo.create.bind(repo);
  const attempts = [];
  repo.create = async (did, ...args) => {
    attempts.push(did);
    if (attempts.length === 1) throw Object.assign(new Error('Rate limited'), { httpStatus: 429, retryAfter: 60 });
    return create(did, ...args);
  };
  await run('recover');
  assert.deepEqual(attempts, [target, unrelated]);
  const { lastRun } = await run('history');
  assert.equal(lastRun.status, 'waiting');
  assert.equal(lastRun.waiting, 1);
  assert.equal(Date.parse(lastRun.retryAt), Date.now() + 60000);
  assert.equal(lastRun.progress.created, 1);
  t.mock.timers.tick(59999);
  await run('tick');
  assert.deepEqual(attempts, [target, unrelated]);
  t.mock.timers.tick(1);
  await run('recover');
  assert.deepEqual(attempts, [target, unrelated, target]);
  assert.equal(repo.durable.entries[target].provenance.run, first.runId);
  assert.deepEqual((await run('history')).interruptedBatches, []);
});

test('policy edits narrow approved jobs without cancelling unrelated or renamed matches', async t => {
  const { preview, run, repo, command } = fixture(t);
  const save = policy => command(['rules', 'activate', '-'], policy);
  const a = 'did:plc:a', b = 'did:plc:b', c = 'did:plc:c', d = 'did:plc:d', added = 'did:plc:added';
  const one = { name: 'First', subjects: [a, b, c] };
  const two = { name: 'Second', list: 'Saved', subjects: [c, d] };
  const lists = [{ name: 'Saved' }];
  await save({ lists, rules: [one, two] });
  const first = await preview({ lists, rules: [one, two] });
  const second = await preview();
  const jobs = [];
  for (const id of [first, second]) jobs.push((await run('rules', 'queue', id)).runId);
  const fresh = await preview({ rules: [{ name: 'Unapproved', subjects: [added] }] });
  await save({ lists: [{ name: 'Saved', enabled: false }], allow: [b],
    rules: [{ name: 'Renamed', subjects: [b, c, added] }, two] });
  const pending = (await run('history')).interruptedBatches.reverse();
  assert.deepEqual(pending.map(batch => batch.runId), jobs);
  assert.deepEqual(pending.map(batch => batch.remaining.map(row => row.did)), [[c], [target]]);
  assert.equal(pending[0].remaining[0].evidence.length, 1);
  await assert.rejects(run('rules', 'queue', fresh), /Rules have changed/);
  await run('recover');
  assert.deepEqual([...repo.snapshot().subjects.keys()].sort(), [target, c].sort());
});

test('policy edits preserve retry deadlines and interrupted ownership', async t => {
  const { preview, run, repo, command, makeDue } = fixture(t);
  const id = await preview();
  const job = await run('rules', 'queue', id);
  repo.fault = { number: 0, phase: 'after' };
  await assert.rejects(run('rules', 'once', id), /Interrupted write/);
  const [before] = (await run('history')).interruptedBatches;
  await command(['rules', 'activate', '-'], { rules: [], lists: [{ name: 'Unrelated' }] });
  assert.deepEqual((await run('history')).interruptedBatches, [before]);
  await run('recover');
  assert.equal(repo.writes, 1);
  makeDue(id);
  await run('recover');
  assert.equal(repo.writes, 1);
  assert.equal((await run('history')).entries[0].provenance.run, job.runId);
  assert.deepEqual((await run('history')).interruptedBatches, []);
});
