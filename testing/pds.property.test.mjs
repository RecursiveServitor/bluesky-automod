import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { inventoryCache } from '../hosted/inventory.mjs';
import { RunScan } from '../scan.mjs';
import { Pds } from '../pds.mjs';
import { check } from './property.mjs';

const did = 'did:plc:owner';
const origin = 'https://pds.example';
const collection = 'app.bsky.graph.block';
const date = '2026-01-01T00:00:00Z';
const config = { accountDid: did, pds: origin };
const record = (attempt, ordinal, subject) => ({
  uri: 'at://' + did + '/' + collection + '/key-' + attempt + '-' + ordinal,
  cid: 'cid-' + attempt + '-' + ordinal,
  value: { $type: collection, subject, createdAt: date },
});

test('inventory reuse requires a live matching head, account and PDS, even across clients', async () => {
  const inventory = inventoryCache();
  let heads = 0, pages = 0, host = origin, cid = 'v1';
  const client = (accountDid = did) => new Pds({ ...config, accountDid }, {
    inventory, resolveOrigin: async () => host,
    readFetch: async url => {
      assert.equal(url.origin, host);
      if (url.pathname.endsWith('.getLatestCommit')) {
        heads++;
        if (!cid) throw new Error('Offline');
        return Response.json({ cid });
      }
      pages++;
      const page = Number(url.searchParams.get('cursor') ?? 0);
      const records = Array.from({ length: 100 }, (_, i) => {
        const row = record(cid, page * 100 + i, 'did:plc:user' + (page * 100 + i));
        return { ...row, uri: row.uri.replace(did, accountDid) };
      });
      return Response.json({ records, cursor: page === 99 ? undefined : String(page + 1) });
    },
  });
  const first = await client().snapshot();
  assert.equal(first.records.size, 10000);
  assert.deepEqual([heads, pages], [2, 100]);
  first.records.clear();
  first.subjects.clear();
  const second = await client().snapshot();
  assert.deepEqual([heads, pages], [3, 100]);
  assert.equal(second.records.size, 10000);
  assert.equal(second.subjects.size, 10000);
  cid = null;
  await assert.rejects(client().snapshot(), /Offline/);
  cid = 'v2';
  assert.equal((await client().snapshot()).commit, cid);
  assert.equal(pages, 200);
  host = 'https://moved.example';
  await client().snapshot();
  assert.equal(pages, 300);
  const other = await client('did:plc:other').snapshot();
  assert.match(other.records.keys().next().value, /^at:\/\/did:plc:other\//);
  assert.equal(pages, 400);
  inventory.drop(did);
  await client().snapshot();
  assert.equal(pages, 500);
});

test('inventory storage evicts least recently used accounts and bypasses oversized snapshots', () => {
  const value = { commit: 'a', records: new Map(), subjects: new Set() };
  const small = inventoryCache(1024, 2);
  for (const key of ['a', 'b']) small.put(key, origin, value);
  assert.deepEqual(small.get('a', origin, 'a'), value);
  small.put('c', origin, value);
  assert.equal(small.get('b', origin, 'a'), undefined);
  assert.deepEqual(small.get('a', origin, 'a'), value);
  small.put('a', origin, { ...value, extra: 'x'.repeat(1024) });
  assert.equal(small.get('a', origin, 'a'), undefined);
  assert.deepEqual(small.get('c', origin, 'a'), value);
});

test('inventory reads every page and discards every snapshot taken during a repo change', async () => {
  const accounts = fc.array(fc.constantFrom('did:plc:ava', 'did:plc:bea', 'did:plc:cam'), { maxLength: 30 });
  await check(fc.asyncProperty(accounts, fc.integer({ min: 1, max: 10 }), fc.integer({ min: 0, max: 3 }),
    async (subjects, pageSize, changing) => {
      let heads = 0;
      const lists = new Map();
      const inventory = inventoryCache();
      const pds = new Pds(config, { inventory, readFetch: async (url, init) => {
        assert.equal(url.origin, origin);
        assert.equal(init.method, 'GET');
        assert.equal(init.headers.authorization, undefined);
        if (url.pathname.endsWith('.getLatestCommit')) {
          const index = heads++;
          const rev = Math.floor(index / 2);
          assert.equal(url.searchParams.get('did'), did);
          return Response.json({ cid: 'rev-' + (rev + Number(index % 2 === 1 && rev < changing)) });
        }
        assert.match(url.pathname, /\.listRecords$/);
        assert.equal(url.searchParams.get('collection'), collection);
        assert.equal(url.searchParams.get('repo'), did);
        const attempt = Math.floor(heads / 2);
        const page = Number(url.searchParams.get('cursor') ?? 0);
        const visited = lists.get(attempt) ?? [];
        assert.equal(page, visited.length, 'pagination must follow the cursor exactly once');
        visited.push(page);
        lists.set(attempt, visited);
        const start = page * pageSize;
        const chosen = attempt < changing ? ['did:plc:discarded', ...subjects] : subjects;
        const records = chosen.slice(start, start + pageSize).map((account, index) => record(attempt, start + index, account));
        return Response.json({ records, cursor: start + pageSize < chosen.length ? String(page + 1) : undefined });
      } });
      if (changing === 3) {
        await assert.rejects(pds.snapshot(), /all three inventory reads/);
      } else {
        const snap = await pds.snapshot();
        assert.equal(snap.commit, 'rev-' + changing);
        assert.deepEqual(snap.subjects, new Set(subjects));
        assert.deepEqual([...snap.records], subjects.map((did, i) => {
          const { uri, ...content } = record(changing, i, did);
          return [uri, content];
        }));
      }
      for (let i = 0; i < changing; i++) assert.equal(inventory.get(did, origin, 'rev-' + i), undefined);
      assert.equal(heads, Math.min(3, changing + 1) * 2);
      for (const [attempt, pages] of lists) {
        const size = subjects.length + Number(attempt < changing);
        assert.equal(pages.length, Math.max(Math.ceil(size / pageSize), 1));
      }
    }), 200);
});

test('inventory fails closed on foreign, malformed, or cyclic page results', async () => {
  const failures = fc.constantFrom('foreign URI', 'wrong type', 'missing CID', 'invalid subject', 'cycle', 'unavailable');
  await check(fc.asyncProperty(failures, fc.integer({ min: 1, max: 5 }), async (failure, prefixLength) => {
    let calls = 0;
    const valid = record(0, 0, 'did:plc:valid');
    const pds = new Pds(config, { readFetch: async url => {
      if (url.pathname.endsWith('.getLatestCommit')) return Response.json({ cid: 'head' });
      calls++;
      if (calls <= prefixLength) {
        return Response.json({ records: [record(0, calls, 'did:plc:valid')], cursor: String(calls) });
      }
      switch (failure) {
        case 'foreign URI':
          return Response.json({ records: [{ ...valid, uri: 'at://did:plc:other/' + collection + '/key' }] });
        case 'wrong type':
          return Response.json({ records: [{ ...valid, value: { ...valid.value, $type: 'app.bsky.feed.like' } }] });
        case 'missing CID':
          return Response.json({ records: [{ ...valid, cid: undefined }] });
        case 'invalid subject':
          return Response.json({ records: [{ ...valid, value: { ...valid.value, subject: 'a.example' } }] });
        case 'cycle':
          return Response.json({ records: [valid], cursor: '1' });
        default:
          return Response.json({ error: 'Unavailable' }, { status: 503 });
      }
    } });
    const message = {
      'missing CID': /Expected a CID/,
      cycle: /Invalid pagination/,
      unavailable: /HTTP 503 Unavailable/,
    };
    await assert.rejects(pds.snapshot(), message[failure] ?? /Invalid block record/);
    assert.equal(calls, prefixLength + 1);
  }), 120);
});

test('OAuth writes pin the inventory origin and send only account block records with their swap guards', async () => {
  await check(fc.asyncProperty(fc.nat(), fc.nat(), async (value, version) => {
    const key = 'key-' + value;
    const cid = 'record-' + version;
    const migrated = 'https://current.example';
    let commit = 'before-' + version;
    const writes = [];
    const pds = new Pds(config, {
      resolveOrigin: async () => migrated,
      readFetch: async url => {
        assert.equal(url.origin, migrated);
        return Response.json(url.pathname.endsWith('.getLatestCommit') ? { cid: commit } : { records: [] });
      },
      openOAuthSession: async expected => {
        assert.equal(expected, migrated);
        return { async fetchHandler(address, options) {
          const url = new URL(address);
          const body = JSON.parse(options.body);
          assert.equal(url.origin, migrated);
          assert.equal(options.method, 'POST');
          assert.equal(options.redirect, 'error');
          assert.equal(options.headers.authorization, undefined);
          assert.equal(body.repo, did);
          assert.equal(body.collection, collection);
          assert.equal(body.swapCommit, commit);
          assert.equal(body.rkey, key);
          writes.push(url.pathname);
          if (url.pathname.endsWith('.createRecord')) {
            assert.deepEqual(body.record, { $type: collection, subject: 'did:plc:target', createdAt: date });
            assert.equal(body.validate, true);
            commit = 'create-' + version;
            return Response.json({ uri: pds.uri(key), cid, commit: { cid: commit } });
          }
          assert.equal(body.swapRecord, cid);
          assert.equal(body.record, undefined);
          commit = 'delete-' + version;
          return Response.json({ commit: { cid: commit } });
        } };
      },
    });
    const before = await pds.snapshot();
    await pds.login('unused-legacy-password');
    const created = await pds.create('did:plc:target', { key, createdAt: date }, before.commit);
    assert.equal(created.cid, cid);
    assert.equal(await pds.remove({ key, cid: created.cid }, created.commit), commit);
    assert.deepEqual(writes, ['/xrpc/com.atproto.repo.createRecord', '/xrpc/com.atproto.repo.deleteRecord']);
  }), 120);
});

test('cancelled block inventory and mute lookups discard partial pages and preserve the stop reason', async () => {
  for (const kind of ['blocks', 'mutes']) {
    const controller = new AbortController();
    const reason = new Error('Stopped');
    const inventory = inventoryCache();
    let pages = 0;
    async function read(url, { signal }) {
      if (String(url).includes('.getLatestCommit')) return Response.json({ cid: 'v1' });
      pages++;
      controller.abort(reason);
      assert.equal(signal.reason, reason);
      if (kind === 'mutes') return Response.json({ profiles: [] });
      return Response.json({ records: [], cursor: 'next' });
    }
    const pds = new Pds(config, { inventory, readFetch: read, openOAuthSession: async () => ({ fetchHandler: read }) });
    pds.scan = new RunScan(controller.signal);
    await assert.rejects(kind === 'blocks' ? pds.snapshot() :
      pds.muteStates(Array.from({ length: 60 }, (_, i) => did + i)), error => error === reason);
    assert.equal(pages, 1);
    assert.equal(inventory.get(did, origin, 'v1'), undefined);
  }
});

test('a single record write cannot confirm an unchanged head or populate the inventory for that revision', async () => {
  const pds = new Pds(config);
  const entry = { key: 'key', createdAt: date, cid: 'owned' };
  pds.write = async () => ({ commit: { cid: 'same' }, cid: 'new', uri: pds.uri(entry.key) });
  await assert.rejects(pds.create('did:plc:a', entry, 'same'), /did not advance/);
  await assert.rejects(pds.remove(entry, 'same'), /did not advance/);
});

test('Stop cancels read requests but leaves an in-flight conditional write connected', async () => {
  const controller = new AbortController();
  const entry = { key: 'test', createdAt: date };
  const pds = new Pds(config, {
    openOAuthSession: async () => ({ fetchHandler: async (url, init) => {
      controller.abort(new Error('Stopped'));
      assert.equal(init.signal.aborted, false);
      return Response.json({ uri: pds.uri(entry.key), cid: 'record', commit: { cid: 'after' } });
    } }),
  });
  pds.scan = new RunScan(controller.signal);
  pds.snapshotOrigin = origin;
  await pds.login();
  assert.equal((await pds.create('did:plc:a', entry, 'before')).commit, 'after');
  assert.equal(pds.scan.metrics.writeRequests, 1);
  await assert.rejects(pds.snapshot(), /Stopped/);
});
