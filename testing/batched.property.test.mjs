import assert from 'node:assert/strict';
import test from 'node:test';
import * as fc from 'fast-check';
import { Pds } from '../pds.mjs';
import { execute, reconcile } from '../reconcile.mjs';
import { fixture, owner } from './fixture.mjs';
import { applyBatch } from './batched-repository.mjs';
import { check } from './property.mjs';

const origin = 'https://pds.example';
const subjects = n => Array.from({ length: n }, (_, i) => 'did:plc:s' + String(i).padStart(4, '0'));
const run = { id: 'one', kind: 'apply' };
const desired = dids => new Map(dids.map(did => [did, ['private']]));

function service() {
  const remote = { records: new Map(), head: 'head-0', requests: [] };
  const client = new Pds({ accountDid: owner, pds: origin }, {
    readFetch: async url => Response.json(url.pathname.endsWith('.listRecords')
      ? { records: [...remote.records.values()] } : { cid: remote.head }),
    openOAuthSession: async () => ({ fetchHandler: async (url, init) => {
      assert.equal(url, origin + '/xrpc/com.atproto.repo.applyWrites');
      const body = JSON.parse(init.body);
      assert.equal(body.repo, owner);
      remote.requests.push(body);
      remote.before?.(body);
      if (body.swapCommit !== remote.head) return Response.json({ error: 'InvalidSwap' }, { status: 400 });
      if (remote.reject) return Response.json({ error: 'RateLimitExceeded' }, { status: 429 });
      const head = 'head-' + remote.requests.length;
      const batch = applyBatch(remote.records, body, head);
      remote.records = batch.records;
      remote.head = head;
      remote.after?.(batch.response);
      return Response.json(batch.response);
    } }),
  });
  async function apply(state, dids, save = () => {}, emit = () => {}) {
    const snapshot = await client.snapshot();
    await client.login();
    const plan = reconcile(client, state, snapshot, desired(dids), true);
    await execute(client, state, snapshot, plan, save, emit, run);
  }
  return { client, remote, apply };
}

test('1000 blocks and unblocks each use five conditional commits with two SQLite checkpoints per commit', async t => {
  const { accounts } = fixture(t);
  const { remote, apply } = service();
  const ids = subjects(1000);
  for (const add of [true, false]) {
    const { state, save } = accounts.load(owner, { trackReplacements: true });
    const checkpoint = [];
    const applied = [];
    remote.before = body => {
      const { entries } = accounts.load(owner).state;
      const intents = Object.values(entries).filter(entry => entry.kind === (add ? 'creating' : 'deleting'));
      assert.deepEqual(intents.map(row => row.key).sort(), body.writes.map(row => row.rkey).sort());
      if (add) assert.ok(intents.every(row => row.baseCommit === remote.head));
    };
    await apply(state, add ? ids : [], keys => {
      save(keys);
      checkpoint.push(keys.length);
    }, event => {
      assert.equal(checkpoint.length % 2, 0);
      assert.equal(event.applied, add ? 'create' : 'delete');
      applied.push(event.did);
    });
    assert.deepEqual(checkpoint, Array(10).fill(200));
    assert.deepEqual(applied, ids);
    assert.equal(remote.requests.length, add ? 5 : 10);
    assert.equal(remote.records.size, add ? 1000 : 0);
    const entries = accounts.load(owner).state.entries;
    assert.equal(Object.keys(entries).length, remote.records.size);
    for (const { value, cid } of remote.records.values()) assert.equal(entries[value.subject].cid, cid);
    assert.equal(accounts.history(owner).length, add ? 1000 : 2000);
  }
});

test('a concurrent replacement rejects the entire mixed batch and stays outside ownership', async () => {
  const { remote, apply } = service();
  const state = { entries: {} };
  const [a, b, c, d] = subjects(4);
  await apply(state, [a, b]);
  const before = structuredClone(state);
  const [uri, original] = [...remote.records][0];
  const manual = { ...original, cid: 'manual' };
  remote.before = () => {
    remote.head = 'manual-head';
    remote.records.set(uri, manual);
  };
  await assert.rejects(apply(state, [c, d]), { xrpcCode: 'InvalidSwap' });
  assert.deepEqual(state, before);
  assert.equal(remote.records.size, 2);
  remote.before = undefined;
  await apply(state, [c, d]);
  assert.equal(remote.records.get(uri), manual);
  assert.equal(state.entries[a].kind, 'held');
  assert.equal(state.entries[b], undefined);
  assert.equal(remote.records.size, 3);
});

test('an unexpected result URI leaves every intent pending until a fresh snapshot', async () => {
  const { remote, apply } = service();
  const state = { entries: {} };
  const ids = subjects(4);
  remote.after = result => { result.results.at(-1).uri = result.results[0].uri; };
  await assert.rejects(apply(state, ids), /Unexpected URI/);
  assert.ok(ids.every(id => state.entries[id].kind === 'creating'));
  assert.equal(state.history, undefined);
  await apply(state, ids);
  assert.equal(remote.requests.length, 1);
  assert.ok(ids.every(id => state.entries[id].kind === 'owned'));
});

test('a rejected batch can retry after an unrelated commit without reusing uncertain ownership', async () => {
  const { remote, apply } = service();
  const state = { entries: {} };
  const ids = subjects(8);
  remote.reject = true;
  await assert.rejects(apply(state, ids), { httpStatus: 429 });
  assert.ok(ids.every(id => state.entries[id].rejected));
  remote.reject = false;
  remote.head = 'unrelated';
  await apply(state, ids);
  assert.equal(remote.records.size, 8);
  assert.equal(state.history.length, 8);
});

test('mixed batches recover lost or incomplete replies exactly once across restart', async () => {
  await check(fc.asyncProperty(fc.integer({ min: 2, max: 60 }), fc.integer({ min: 0, max: 5 }),
    fc.boolean(), async (size, fault, deleteAll) => {
      const { remote, apply } = service();
      const ids = subjects(size * 2);
      const old = ids.filter((_, i) => i % 2 === 0);
      const target = deleteAll ? [] : ids.filter((_, i) => i % 2 !== 0);
      let state = { entries: {} }, durable;
      await apply(state, old);
      remote.after = response => {
        if (fault === 0) throw Error('Lost response');
        if (fault === 1) delete response.results;
        if (fault === 2) delete response.commit;
        if (fault === 3) response.results.pop();
        if (fault === 4) response.results[1].$type = 'unknown';
        if (fault === 5) response.commit.cid = 'head-1';
      };
      await assert.rejects(apply(state, target, () => { durable = structuredClone(state); }));
      state = durable;
      assert.equal(state.history.length, old.length);
      remote.after = undefined;
      await apply(state, target);
      await apply(state, target);
      assert.equal(remote.requests.length, 2);
      assert.deepEqual(Object.keys(state.entries).sort(), target);
      assert.deepEqual(state.history.filter(e => e.action === 'pruned').map(e => e.did), old);
      assert.equal(state.history.length, 2 * old.length + target.length);
      for (const { value, cid } of remote.records.values()) assert.equal(state.entries[value.subject].cid, cid);
    }), 60);
});

test('overlapping mute calls share a single app-password refresh', async t => {
  const client = new Pds({ accountDid: owner, pds: origin });
  client.acceptSession({ did: owner, accessJwt: 'old', refreshJwt: 'refresh' });
  client.sessionTime = 0;
  let refreshes = 0, writes = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname.endsWith('.refreshSession')) {
      assert.equal(init.headers.authorization, 'Bearer refresh');
      refreshes++;
      return Response.json({ did: owner, accessJwt: 'new', refreshJwt: 'rotated' });
    }
    assert.equal(init.headers.authorization, 'Bearer new');
    writes++;
    return new Response(null, { status: 204 });
  });
  await Promise.all(subjects(4).map(did => client.setMute(did, 1)));
  assert.equal(refreshes, 1);
  assert.equal(writes, 4);
});
