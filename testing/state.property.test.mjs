import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { accountStore } from '../state.mjs';
import { runCommand } from '../commands.mjs';
import { check } from './property.mjs';
import { Repository } from './repository.mjs';

const owner = 'did:plc:owner';
const subjects = ['a', 'b', 'c'].map(value => 'did:plc:' + value);

test('one-time batches survive write failures at any position and respect intervening overrides', async () => {
  await check(fc.asyncProperty(fc.integer({ min: 1, max: 10 }), fc.nat(), fc.constantFrom('before', 'after'),
    fc.array(fc.constantFrom('none', 'manual', 'hold'), { minLength: 10, maxLength: 10 }),
    async (length, index, phase, overrides) => {
      const db = new DatabaseSync(':memory:');
      try {
        const accounts = accountStore(db);
        accounts.importAccount(owner, JSON.stringify({ accountDid: owner, pds: 'https://test.example', rules: [] }));
        const repo = new Repository();
        repo.login = async () => {};
        Object.defineProperty(repo, 'durable', { get: () => accounts.load(owner).state });
        const candidates = Array.from({ length }, (_, n) => 'did:plc:subject' + n);
        const inputText = JSON.stringify({ allow: [], rules: [{ name: 'Once', subjects: candidates }] });
        async function command(...args) {
          const result = [];
          await runCommand(args, { accounts, expectedAccount: owner, inputText,
            makePds: () => repo, emit: row => result.push(row) });
          return result[0];
        }
        const { previewId } = await command('rules', 'preview', '-');
        const position = index % length;
        repo.fault = { number: position, phase };
        await assert.rejects(command('rules', 'once', previewId), /Interrupted write/);
        const { lastRun } = await command('history');
        const { state, save } = accounts.load(owner);
        const expected = [];
        for (const [i, did] of candidates.entries()) {
          if (i <= position || overrides[i] === 'none') expected.push(did);
          else if (overrides[i] === 'hold') state.entries[did] = { kind: 'held', reason: 'User override' };
          else repo.foreign(did);
        }
        save();
        // A missing unconfirmed write after an unrelated commit must be held.
        if (phase === 'before' && repo.records.size > position) expected.splice(position, 1);
        await command('rules', 'once', previewId);
        const history = await command('history');
        assert.deepEqual(history.interruptedBatches, []);
        assert.deepEqual(repo.changes.map(row => row.did), expected);
        assert.deepEqual(accounts.runHistory(owner, lastRun.id).filter(row => row.action === 'blocked')
          .map(row => row.did), expected);
        await assert.rejects(command('rules', 'once', previewId));
        if (expected.length) await command('undo', lastRun.id);
        assert.ok([...repo.records.values()].every(row => row.actor === 'manual'));
      } finally {
        db.close();
      }
    }), 100);
});

test('SQLite checkpoints agree with entry and event histories across repeated loads', async () => {
  const operations = fc.array(fc.record({
    subject: fc.constantFrom(...subjects),
    hold: fc.boolean(),
    single: fc.boolean(),
  }), { maxLength: 35 });
  await check(fc.asyncProperty(operations, async sequence => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = accountStore(db);
      store.importAccount(owner, null);
      const expected = {};
      const history = [];
      for (const [index, operation] of sequence.entries()) {
        const { subject, hold, single } = operation;
        const { state, save } = store.load(owner, { subject: single ? subject : undefined });
        const event = { did: subject, action: hold ? 'held' : 'resumed', provenance: { run: 'step-' + (index % 2) } };
        state.history = [event];
        if (hold) {
          expected[subject] = { kind: 'held', reason: 'Manual hold' };
          state.entries[subject] = expected[subject];
        } else {
          delete expected[subject];
          delete state.entries[subject];
        }
        history.unshift(event);
        save(single ? subject : undefined);
        save(single ? subject : undefined);
        assert.deepEqual(store.load(owner).state.entries, expected);
        assert.deepEqual(store.history(owner, subject), history.filter(row => row.did === subject));
        assert.deepEqual(store.runHistory(owner, event.provenance.run),
          history.filter(row => row.provenance.run === event.provenance.run).toReversed());
      }
      assert.deepEqual(store.history(owner), history);
    } finally {
      db.close();
    }
  }), 100);
});

test('a failed event insert rolls back the block ownership checkpoint', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = accountStore(db);
    const [did] = subjects;
    store.importAccount(owner, null);
    const { state, save } = store.load(owner);
    state.entries[did] = { kind: 'held', reason: 'Manual hold' };
    state.history = [{ did, action: 'held' }];
    db.exec("CREATE TRIGGER reject_event BEFORE INSERT ON state_events BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    assert.throws(() => save(did), /test failure/);
    assert.deepEqual(store.load(owner).state.entries, {});
    assert.deepEqual(store.history(owner), []);

    db.exec('DROP TRIGGER reject_event');
    save(did);
    assert.deepEqual(store.load(owner).state.entries, state.entries);
    assert.deepEqual(store.history(owner), [{ did, action: 'held' }]);
  } finally {
    db.close();
  }
});

test('history pages cover the original changes exactly once while newer events arrive', async () => {
  await check(fc.property(fc.integer({ min: 1, max: 160 }), fc.boolean(), fc.integer({ min: 1, max: 30 }),
    (count, filter, extra) => {
      const db = new DatabaseSync(':memory:');
      try {
        const store = accountStore(db);
        const did = subjects[0];
        const entries = Object.fromEntries(Array.from({ length: count }, (_, n) => ['did:plc:s' + n, { kind: 'held' }]));
        const history = Array.from({ length: count }, (_, n) => ({ did: n % 3 ? did : subjects[1], action: 'held', n }));
        store.importAccount(owner, null, { entries, history });
        const expected = history.filter(row => !filter || row.did === did).reverse();
        const options = filter ? { account: did } : {};
        const first = store.historyPage(owner, options);
        assert.equal(first.changes.total, expected.length);
        const seen = [...first.events];
        for (let changes = 2; changes <= first.changes.pages; changes++) {
          const { state, save } = store.load(owner, { includeEntries: false });
          state.history = Array.from({ length: extra }, () => ({ did, action: 'resumed' }));
          save();
          const next = store.historyPage(owner, { ...options, changes, through: first.changes.total });
          assert.equal(next.newer, (changes - 1) * extra);
          assert.ok(next.events.length <= 25);
          seen.push(...next.events);
        }
        assert.deepEqual(seen, expected);
        const trackedDids = [];
        for (let tracked = 1; tracked <= first.tracked.pages; tracked++) {
          const rows = store.historyPage(owner, { ...options, tracked }).entries;
          assert.ok(rows.length <= 25);
          trackedDids.push(...rows.map(entry => entry.did));
        }
        assert.deepEqual(trackedDids, filter ? [] : Object.keys(entries).sort());
      } finally {
        db.close();
      }
    }), 100);
});

test('paged history keeps Undo for off-page blocks and bounds large batch evidence', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const accounts = accountStore(db);
    const config = JSON.stringify({ accountDid: owner, pds: 'https://test.example', rules: [] });
    const candidates = Array.from({ length: 60 }, (_, i) => 'did:plc:s' + i);
    accounts.importAccount(owner, config);
    const repo = new Repository();
    async function command(...args) {
      const output = [];
      await runCommand(args, { accounts, expectedAccount: owner, makePds: () => repo, emit: row => output.push(row),
        inputText: JSON.stringify({ allow: [], rules: [{ name: 'Once', subjects: candidates }] }) });
      return output[0];
    }
    const { previewId } = await command('rules', 'preview', '-');
    const { runId } = await command('rules', 'queue', previewId);
    const { state, save } = accounts.load(owner);
    const provenance = { run: runId };
    for (const did of candidates) state.entries[did] = { kind: 'held' };
    const last = candidates.toSorted().at(-1);
    state.entries[last] = { kind: 'owned', provenance };
    state.history = [{ did: last, action: 'blocked', provenance }];
    save();
    const [full] = (await command('history')).interruptedBatches;
    assert.equal(full.remaining.length, 59);
    const page = await command('history', 'page');
    assert.equal(page.interruptedBatches[0].candidates.total, 59);
    assert.equal(page.interruptedBatches[0].remaining, undefined);
    assert.ok(!page.entries.some(entry => entry.did === last));
    assert.deepEqual(page.undoableRuns, [runId]);
    const remaining = [];
    for (const n of [1, 2, 3]) {
      const result = await command('history', 'page', 'batch=' + previewId, 'candidates=' + n);
      remaining.push(...result.interruptedBatches[0].remaining);
    }
    assert.deepEqual(remaining, full.remaining);
    state.entries[last] = { kind: 'held' };
    save();
    assert.deepEqual((await command('history', 'page')).undoableRuns, []);
  } finally {
    db.close();
  }
});

test('run summaries and details page independently across retries, releases, filters and tenants', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = accountStore(db);
  const second = 'did:plc:second';
  const run = '01234567-aaaa-4444-9999-0123456789ab';
  const event = (did, action) => ({ did, action, provenance: { run } });
  const append = (did, events) => {
    const { state, save } = store.load(did);
    state.history = events;
    save();
  };
  for (const did of [owner, second]) {
    store.importAccount(did, JSON.stringify({ accountDid: did, pds: 'https://test.example', rules: [] }));
  }
  const writes = Array.from({ length: 60 }, (_, i) => event(subjects[i % 3], i % 2 ? 'blocked' : 'muted'));
  append(second, [event(subjects[1], 'blocked')]);
  append(owner, [...writes.slice(0, 30), ...Array.from({ length: 25 }, () => event(subjects[0], 'released')), ...writes.slice(30)]);
  const groups = store.historyPage(owner, { group: 'runs' });
  assert.equal(groups.changes.total, 26);
  assert.equal(groups.changes.through, 85);
  assert.deepEqual(groups.events[0].group, { blocked: 30, muted: 30 });
  assert.ok(groups.events.slice(1).every(row => !row.group));
  append(owner, [event(subjects[0], 'blocked'), { did: subjects[1], action: 'resumed' }]);
  const next = store.historyPage(owner, { group: 'runs', changes: 2, through: 85 });
  assert.equal(next.newer, 2);
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0].action, 'released');
  assert.deepEqual(store.historyPage(owner, { group: 'runs', account: subjects[1] }).events[1].group,
    { blocked: 10, muted: 10 });
  const page = changes => store.historyPage(owner, { run, changes, through: 60 }).events;
  assert.deepEqual([...page(1), ...page(2), ...page(3)], writes.reverse());
  assert.equal(store.historyPage(owner, { run, account: subjects[2] }).events.length, 20);
  assert.equal(store.historyPage(second, { run }).events.length, 1);
  assert.equal(store.historyPage(owner, { group: 'runs', changes: 9999 }).changes.page, 2);
});

test('mute ownership in grouped history uses an indexed lookup on an existing database', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const run = '12345678-9abc-4def-abcd-000000000001';
  const provenance = { run };
  accountStore(db).importAccount(owner, '{}', {
    entries: { [subjects[0]]: { mute: { kind: 'owned', mask: 1, baseline: 0, provenance } } },
    history: [{ action: 'muted', did: subjects[0], provenance }],
  });
  db.exec('DROP INDEX state_owned_mute_run');
  const prepare = db.prepare.bind(db);
  let lookup;
  t.mock.method(db, 'prepare', sql => {
    if (sql.includes('UNION ALL SELECT 1 FROM state_entries')) lookup = sql;
    return prepare(sql);
  });
  const store = accountStore(db);
  assert.deepEqual(store.historyPage(owner, { group: 'runs' }).undoableRuns, [run]);
  const plan = prepare('EXPLAIN QUERY PLAN ' + lookup).all(owner, run, owner, run);
  assert.ok(plan.some(row => /SEARCH .*state_owned_mute_run/.test(row.detail)), JSON.stringify(plan));
});
