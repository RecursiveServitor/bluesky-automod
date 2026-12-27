import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { accountStore } from '../state.mjs';
import { check } from './property.mjs';

const owner = 'did:plc:owner';
const subjects = ['a', 'b', 'c'].map(value => 'did:plc:' + value);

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
