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
