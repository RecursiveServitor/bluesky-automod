import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import * as fc from 'fast-check';
import { canonicalList, ownLists, sourceReader } from '../public-lists.mjs';
import { currentImportPlan, importedMemberships, validImportArgs } from '../imports.mjs';
import { accountStore } from '../state.mjs';
import { matches } from '../pds.mjs';
import { check } from './property.mjs';

const account = 'did:plc:owner';
const other = 'did:plc:other';
const uri = 'at://' + other + '/app.bsky.graph.list/test';
const list = { name: 'Test', creator: { did: other }, uri, purpose: 'app.bsky.graph.defs#modlist', cid: 'same' };
const item = i => ({ uri: 'at://' + other + '/app.bsky.graph.listitem/' + i, subject: { did: 'did:plc:a' + i } });

test('only canonical Bluesky list links are accepted and every remote page is checked', async () => {
  for (const invalid of ['http://bsky.app/profile/a/lists/b', 'https://bsky.app.example/profile/a/lists/b',
    'https://bsky.app/profile/a/post/b', 'at://did:plc:other/app.bsky.graph.list/..', uri + '/extra']) {
    await assert.rejects(canonicalList(invalid));
  }
  assert.equal(await canonicalList('https://bsky.app/profile/' + other + '/lists/test/'), uri);
  assert.equal(await canonicalList('https://bsky.app/profile/' + encodeURIComponent(other) + '/lists/test'), uri);
  for (const invalid of [['imports', 'mirror', '--config', 'x'], ['imports', 'preview'], ['imports', 'sync', '-x'],
    ['imports', 'snapshot', 'disabled'], ['imports', 'preview', 'all', uri]]) assert.equal(validImportArgs(invalid), false);
  for (const bad of [
    { list: { ...list, purpose: 'app.bsky.graph.defs#curatelist' } },
    { list: { ...list, creator: { did: account } } },
    { list: { ...list, cid: 'new' } }, { list: { ...list, uri: uri + 'changed' } },
    { items: [item(0)] }, { items: [{ ...item(1), subject: { did: 'bad' } }] },
    { items: [{ ...item(1), uri: 'at://did:plc:owner/app.bsky.graph.listitem/1' }] },
    { cursor: 'loop' }, { items: null },
  ]) {
    const read = sourceReader({ account, readFetch: async url => {
      assert.equal(url.origin, 'https://public.api.bsky.app');
      return Response.json(url.searchParams.has('cursor') ? { list, items: [item(1)], ...bad } :
        { list, items: [item(0)], cursor: 'loop' });
    } });
    await assert.rejects(read(uri));
  }
  const short = sourceReader({ account, readFetch: async () =>
    Response.json({ list: { ...list, listItemCount: 2 }, items: [item(0)] }) });
  await assert.rejects(short(uri), /incomplete/);
});

test('owner scans reject mixed revisions and retry the complete inventory', async () => {
  const local = uri.replace(other, account);
  const heads = ['before', 'after', 'after', 'after'];
  let scan = 0;
  const pds = { account, origin: 'https://test.example', head: () => heads.shift(), readFetch: async url => {
    const type = url.searchParams.get('collection');
    if (type === 'app.bsky.graph.list') {
      scan++;
      return Response.json({ records: [{ uri: local, value: { $type: type, purpose: list.purpose, name: list.name } }] });
    }
    return Response.json({ records: [{ uri: item(1).uri.replace(other, account), value: {
      $type: type, subject: 'did:plc:scan' + scan, list: local,
    } }] });
  } };
  assert.deepEqual((await ownLists(pds)).get(local).subjects, ['did:plc:scan2']);
  await assert.rejects(ownLists({ ...pds, head: () => ++scan }), /changed/);
});

test('a failed import rolls back list identities, membership, policy and the background job together', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON');
    const store = accountStore(db);
    store.importAccount(account, null);
    const { state, save } = store.load(account, { includePreviews: true });
    const row = { uri, subjects: [account], mode: 'snapshot' };
    state.activePolicy = { lists: [{ name: 'One' }, { name: 'Two' }] };
    state.syncLists = state.activePolicy.lists;
    state.importChanges = state.syncLists.map(({ name }) => ({ ...row, list: name }));
    state.previews.test = { runId: 'test' };
    assert.throws(() => save(), /UNIQUE/);
    assert.deepEqual(store.imports(account), []);
    assert.deepEqual(store.listNames(account), []);
    assert.deepEqual(store.interruptedPreviews(account), []);
    assert.equal(store.load(account).state.activePolicy, undefined);
  } finally {
    db.close();
  }
});

test('shared mirror changes only narrow a queued import, preserving each surviving explanation', async () => {
  const people = ['did:plc:amy', 'did:plc:bea', 'did:plc:cam', 'did:plc:dan'];
  const members = fc.subarray(people);
  const spec = fc.record({ before: members, after: members, exceptions: members });
  await check(fc.asyncProperty(fc.array(spec, { minLength: 1, maxLength: 8 }), async changes => {
    const lists = changes.map((_, i) => ({ name: 'List ' + i, enabled: true, subjects: [], includes: [] }));
    const rows = key => changes.map((pair, i) => ({
      list: lists[i].name, subjects: pair[key], uri: uri + i, mode: 'mirror',
      exceptions: key === 'after' ? pair.exceptions : [],
    }));
    const initial = await matches({ lists, rules: [] }, undefined, { submissions: importedMemberships(rows('before')) });
    const result = currentImportPlan([...initial].map(([did, evidence]) => ({ did, evidence })), rows('after'));
    const active = await matches({ lists, rules: [] }, undefined, { submissions: importedMemberships(rows('after')) });
    for (const did of people) {
      const current = changes.flatMap(({ after, exceptions }, i) =>
        after.includes(did) && !exceptions.includes(did) ? [uri + i] : []);
      assert.deepEqual(active.get(did)?.map(ref => ref.uri) ?? [], current);
      const expected = changes.flatMap(({ before, after, exceptions }, i) =>
        before.includes(did) && after.includes(did) && !exceptions.includes(did) ? [uri + i] : []);
      assert.deepEqual(result.find(row => row.did === did)?.evidence.map(ref => ref.uri) ?? [], expected);
    }
    assert.equal(new Set(result.map(row => row.did)).size, result.length);
  }), 250);
});
