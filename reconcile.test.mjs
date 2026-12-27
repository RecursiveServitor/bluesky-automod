import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execute, reconcile } from './reconcile.mjs';
import { targets } from './pds.mjs';

const account = 'did:plc:owner';
const subject = 'did:plc:subject';
const other = 'did:plc:other';
const allow = 'did:plc:allow';
const key = '3jzfcijpj2z2a';
const typed = 'app.bsky.graph.block';
const pds = { uri: key => 'at://' + account + '/' + typed + '/' + key };
const desired = new Map([[subject, new Set(['A', 'B'])]]);
const empty = new Map();
const owned = { kind: 'owned', key, cid: 'original' };
const createdAt = '2026-12-27T00:00:00.000Z';

function ledger(entry) {
  return { entries: entry ? { [subject]: { ...entry } } : {} };
}

function snapshot(cid, commit = 'head', date = createdAt) {
  const value = { $type: typed, subject, createdAt: date };
  const records = new Map(cid ? [[pds.uri(key), { cid, value }]] : []);
  return { commit, records, subjects: new Set(cid ? [subject] : []) };
}

test('overlapping rules compose and a private allow rule wins', async () => {
  const uri = 'at://did:plc:post/app.bsky.feed.post/3jzfcijpj2z2a';
  let reads = 0;
  const result = await targets({
    accountDid: account, allow: [allow],
    rules: [
      { name: 'A', subjects: [account, subject, allow], likesOf: [uri] },
      { name: 'B', subjects: [subject], likesOf: [uri] },
    ],
  }, async () => {
    reads++;
    return [other, allow];
  });
  assert.equal(reads, 1);
  assert.deepEqual(result, new Map([
    [subject, new Set(['A', 'B'])],
    [other, new Set(['A', 'B'])],
  ]));
});

test('existing blocks are never adopted or pruned', () => {
  const state = ledger();
  assert.equal(reconcile(pds, state, snapshot('manual'), desired, true)[0].action, 'existing');
  assert.equal(state.entries[subject].kind, 'external');
  assert.deepEqual(reconcile(pds, state, snapshot('manual'), empty, true), []);
});

test('manual unblocks are respected for observed and owned blocks', () => {
  for (const entry of [owned, { kind: 'external' }]) {
    const state = ledger(entry);
    assert.equal(reconcile(pds, state, snapshot(), desired, false)[0].action, 'hold');
    assert.equal(state.entries[subject].kind, 'held');
    assert.equal(reconcile(pds, state, snapshot(), desired, false)[0].action, 'hold');
  }
});

test('only an exact owned record can be selected for pruning', () => {
  assert.equal(reconcile(pds, ledger(owned), snapshot('original'), empty, false)[0].action, 'retain');
  assert.equal(reconcile(pds, ledger(owned), snapshot('original'), empty, true)[0].action, 'delete');
  assert.equal(reconcile(pds, ledger(owned), snapshot('replacement'), empty, true)[0].action, 'hold');
  assert.equal(reconcile(pds, ledger(owned), snapshot('original'), desired, true)[0].action, 'owned');
});

test('an interrupted create is recovered by the saved key and exact value', () => {
  const pending = { kind: 'creating', key, createdAt, baseCommit: 'before' };
  const state = ledger(pending);
  assert.equal(reconcile(pds, state, snapshot('original'), desired, false)[0].action, 'owned');
  assert.deepEqual(state.entries[subject], { ...owned, rules: ['A', 'B'] });
  assert.equal(state.history[0].action, 'blocked');
  const mismatch = ledger(pending);
  assert.equal(reconcile(pds, mismatch, snapshot('replacement', 'head', 'different'), desired, true)[0].action, 'hold');
  const absent = ledger(pending);
  assert.equal(reconcile(pds, absent, snapshot(), desired, true)[0].action, 'hold');
  const retry = ledger(pending);
  assert.equal(reconcile(pds, retry, snapshot(undefined, 'before'), desired, false)[0].action, 'create');
  assert.equal(retry.entries[subject].key, key);
});

test('a failed delete keeps the intent and writes only the exact CID', async () => {
  const state = ledger(owned);
  let saved;
  const brokenPds = {
    ...pds,
    async remove(entry, commit) {
      assert.equal(saved.entries[subject].kind, 'deleting');
      assert.equal(entry.cid, 'original');
      assert.equal(commit, 'head');
      throw new Error('simulated lost response');
    },
  };
  const before = snapshot('original');
  const plan = reconcile(pds, state, before, empty, true);
  await assert.rejects(execute(brokenPds, state, before, plan, async () => {
    saved = structuredClone(state);
  }), /lost response/);
  assert.equal(reconcile(pds, saved, snapshot(undefined, 'after'), empty, true).length, 0);
  assert.deepEqual(saved.entries, {});
});

test('a concurrent manual block defeats a fresh create without claiming it', async () => {
  const state = ledger();
  const before = snapshot();
  const plan = reconcile(pds, state, before, desired, false);
  let saved;
  const racingPds = {
    ...pds,
    async create(did, entry, commit) {
      assert.equal(saved.entries[did].key, entry.key);
      assert.equal(commit, 'head');
      throw Object.assign(new Error('InvalidSwap'), { xrpcCode: 'InvalidSwap' });
    },
  };
  await assert.rejects(execute(racingPds, state, before, plan, async () => {
    saved = structuredClone(state);
  }), /InvalidSwap/);
  assert.deepEqual(saved.entries, {});
  assert.equal(reconcile(pds, saved, snapshot('manual', 'updated'), desired, true)[0].action, 'existing');
});

test('a release recovered after a lost response holds the account even if its rules still match', async () => {
  const state = ledger({ ...owned, rules: ['Personal exclusions'] });
  let saved;
  const before = snapshot('original');
  const release = reconcile(pds, state, before, empty, false, subject);
  const brokenPds = {
    ...pds,
    async remove() {
      assert.equal(saved.entries[subject].deleteMode, 'release');
      throw new Error('simulated lost response');
    },
  };
  await assert.rejects(execute(brokenPds, state, before, release, async () => {
    saved = structuredClone(state);
  }), /lost response/);
  assert.equal(reconcile(pds, saved, snapshot(undefined, 'after'), desired, false)[0].action, 'hold');
  assert.equal(saved.entries[subject].kind, 'held');
  assert.deepEqual(saved.history[0].rules, ['Personal exclusions']);
  assert.equal(saved.history[0].action, 'released');
});
