import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../hosted/store.mjs';
import { setImmediate } from 'node:timers/promises';
import { createHostedApp } from '../hosted/app.mjs';
import { runCommand } from '../commands.mjs';
import { fixture, owner, target } from './fixture.mjs';
import { extensionRequest } from '../hosted/extensions.mjs';

const author = 'did:plc:author';
const second = 'did:plc:second';
const post = 'at://' + author + '/app.bsky.feed.post/post';
const uri = 'at://' + author + '/app.bsky.graph.list/list';
const rule = { name: 'Post', likesOf: [post] };
const missing = () => Response.json({ error: 'NotFound' }, { status: 404 });
const likes = (...dids) => Response.json({ likes: dids.map(did => ({ actor: { did } })) });

function setup(t) {
  const f = fixture(t);
  const { repo, command } = f;
  const settings = new Map();
  repo.muteStates = async dids => new Map(dids.map(did => [did, { mask: settings.get(did) ?? 0 }]));
  repo.setMute = async (did, mask) => mask ? settings.set(did, mask) : settings.delete(did);
  repo.account = owner;
  const members = new Set([target]);
  repo.readFetch = async () => Response.json({
    list: { name: 'Source', creator: { did: author }, uri, purpose: 'app.bsky.graph.defs#modlist' },
    items: [...members].map((did, i) => ({ uri: 'at://' + author + '/app.bsky.graph.listitem/i' + i, subject: { did } })),
  });
  const activate = (rules = [], lists = []) => command(['rules', 'activate', '-'], { rules, lists });
  return { ...f, settings, activate, members };
}

test('post previews inherit defaults and snapshot the observed users, including existing mutes', async t => {
  const { command, run, accounts, activate, repo, settings } = setup(t);
  const previews = new Set();
  const store = { accounts, extension: () => ({ did: owner, scope: 'manage', id: 'device' }),
    extensionPreview: (_, id) => previews.add(id), ownsPreview: (_, id) => previews.has(id) };
  const request = body => extensionRequest({ store, operate: async (_, args, draft) => [await command(args, draft)],
    findAccount: async did => did, body: { actor: author, key: 'post', ...body }, token: 'local' });
  let users = [target, second];
  t.mock.method(globalThis, 'fetch', async () => likes(...users));
  settings.set(second, 1);
  await activate([], [{ name: 'Quiet', action: 'mute-reposts' }]);
  const preview = await request({ action: 'preview', moderation: 'mute-reposts' });
  assert.equal(preview.defaults.Quiet, 'mute-reposts');
  assert.equal(preview.total, 2);
  assert.equal(preview.creates, 1);
  users = ['did:plc:new'];
  const save = { action: 'watch', snapshotId: preview.snapshotId, list: 'Quiet', inherit: true,
    moderation: 'mute-reposts', name: 'Fixed' };
  await assert.rejects(request({ ...save, moderation: 'block' }), /List action changed/);
  await assert.rejects(request({ ...save, key: 'other' }), /Preview/);
  await request(save);
  const fixed = (await run('rules', 'show')).rules[0];
  assert.deepEqual(fixed.subjects.sort(), [target, second].sort());
  assert.deepEqual(fixed.likesOf, []);
  assert.equal(fixed.action, undefined);
  await run('tick');
  assert.equal(settings.get(target), 1);
  assert.equal(settings.has(users[0]), false);
  assert.equal(repo.records.size, 0);
  await request({ action: 'watch', name: 'Live', inherit: true, moderation: 'mute-reposts', list: 'Quiet' });
  await run('tick');
  assert.equal(settings.get(users[0]), 1);
  assert.equal(repo.records.size, 0);
});

test('CLI snapshot replaces only the selected post sources and leaves activation explicit', async t => {
  const { command, run } = setup(t);
  t.mock.method(globalThis, 'fetch', async () => likes(second, second));
  const result = await command(['rules', 'snapshot', '-', 'rule=Post'], {
    rules: [{ ...rule, subjects: [target] }, { ...rule, name: 'Another' }], allow: [second],
  });
  assert.deepEqual(result.rules[0].subjects, [target, second]);
  assert.deepEqual(result.rules[0].likesOf, []);
  assert.deepEqual(result.rules[1].likesOf, [post]);
  assert.equal((await run('rules', 'show')).rules.length, 0);
  await command(['rules', 'activate', '-'], result);
  assert.deepEqual((await run('rules', 'show')).allow, [second]);
});

test('unavailable posts leave membership readable and interrupted undo recoverable', async t => {
  const { activate, run, repo, preview } = setup(t);
  let broken = true;
  t.mock.method(globalThis, 'fetch', async () => broken ? missing() : likes());
  await activate([rule], [{ name: 'Separate', subjects: [author] }]);
  const id = await preview({ rules: [{ name: 'Batch', subjects: [target, second] }], lists: [] });
  const { runId } = await run('rules', 'queue', id);
  repo.fault = { number: 1, phase: 'before' };
  await run('recover');
  const members = await run('lists', 'inspect', 'Separate');
  assert.equal(members.members[0].did, author);
  assert.equal(members.unavailable[0].rule, rule.name);
  assert.equal((await run('lists', 'why', author)).lists[0].name, 'Separate');
  await assert.rejects(run('undo', runId), /Undo incomplete/);
  const history = await run('history', 'page');
  assert.equal(history.pendingUndos[0].runId, runId);
  assert.equal(history.interruptedBatches.length, 0);
  await run('recover');
  assert.equal(repo.records.size, 1);
  broken = false;
  await run('undo', runId);
  assert.equal(repo.records.size, 0);
  assert.equal((await run('history')).pendingUndos, undefined);
});

test('a failed mirror is visible in the run summary while retaining saved members', async t => {
  const { run, repo } = setup(t);
  const imported = await run('imports', 'mirror', uri);
  await run('rules', 'discard', imported.jobId);
  repo.readFetch = async () => missing();
  await run('tick');
  const { lastRun } = await run('history');
  assert.equal(lastRun.status, 'partial');
  assert.equal(lastRun.staleMirrors[0].list, 'Source');
  assert.equal(repo.records.size, 1);
});

test('a hidden direct mute skipped after approval leaves a reason and durable event', async t => {
  const { run, repo, preview } = setup(t);
  const id = await preview({ rules: [{ name: 'Quiet', subjects: [target], action: 'mute' }] });
  await run('rules', 'queue', id);
  repo.muteStates = async () => new Map([[target, { mask: 7, byList: true }]]);
  await run('recover');
  const history = await run('history');
  assert.equal(history.lastRun.status, 'partial');
  assert.equal(history.lastRun.progress.skipped, 1);
  assert.equal(history.events[0].action, 'mute-skipped');
  assert.match(history.events[0].reason, /hidden/);
});

test('renaming preserves identity, imports, exceptions, daemon members, includes and queued approvals', async t => {
  const { activate, run, command, accounts, repo, members } = setup(t);
  members.add(author);
  const imported = await run('imports', 'mirror', uri);
  await run('imports', 'skip', 'Source', author);
  await activate([{ name: 'Extra', list: 'Source', subjects: [second] }],
    [{ name: 'Source' }, { name: 'Group', includes: ['Source'] }]);
  const before = accounts.listId(owner, 'Source');
  const submit = name => command(['submit', '-', name], { requestId: 'original', dids: [second] });
  const receipt = await submit('Source');
  const original = await run('rules', 'show');
  await assert.rejects(run('lists', 'rename', 'Source', 'Group'), /unused/);
  const next = await run('lists', 'rename', 'Source', 'New', original.revision);
  assert.equal(next.rules[0].list, 'New');
  assert.deepEqual(next.lists[1].includes, ['New']);
  assert.equal(accounts.listId(owner, 'New'), before);
  assert.equal(accounts.members(owner)[0].list, 'New');
  assert.deepEqual(await submit('New'), receipt);
  assert.equal(accounts.imports(owner)[0].list, 'New');
  assert.deepEqual(accounts.imports(owner)[0].exceptions, [author]);
  assert.equal(accounts.preview(owner, imported.jobId).plan[0].evidence[0].list, 'New');
  assert.equal(repo.durable.entries[second].provenance.evidence[0].list, 'New');
  assert.equal(accounts.runHistory(owner, receipt.runId)[0].provenance.evidence[0].list, 'Source');
  await assert.rejects(run('lists', 'rename', 'New', 'Again', original.revision), /Rules have changed/);
  await run('recover');
  assert.ok(repo.snapshot().subjects.has(target));
});

test('renamed lists retain scoped daemon credentials across a restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'automod-rename-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  let store = openStore(directory);
  store.invite(owner);
  store.accounts.importAccount(owner, JSON.stringify({ accountDid: owner, pds: 'https://test.example', rules: [] }));
  const run = (args, draft) => runCommand(args, { expectedAccount: owner, accounts: store.accounts,
    emit() {}, inputText: JSON.stringify(draft) });
  await run(['rules', 'activate', '-'], { rules: [], lists: [{ name: 'Books' }] });
  const token = store.rotateSubmissionToken(owner, 'Books', ['mute-quotes']);
  await run(['lists', 'rename', 'Books', 'Stories']);
  store.close();
  store = openStore(directory);
  t.after(() => store.close());
  assert.deepEqual({ ...store.submissionScope(token) }, { did: owner, list: 'Stories', actions: ['mute-quotes'] });
  assert.equal(store.hasSubmissionToken(owner, 'Books'), false);
});

test('hidden mute settings keep undo pending until they can be checked', async t => {
  const { run, activate, settings, repo } = setup(t);
  await activate([{ name: 'Quiet', subjects: [target], action: 'mute' }]);
  await run('apply');
  const { id } = (await run('history')).lastRun;
  const read = repo.muteStates;
  repo.muteStates = async () => new Map([[target, { mask: 7, byList: true }]]);
  await assert.rejects(run('undo', id), /direct mute settings/);
  assert.equal((await run('history')).pendingUndos[0].runId, id);
  repo.muteStates = read;
  await run('undo', id);
  assert.equal(settings.size, 0);
});

test('snapshot pages are scoped, expire, and cannot authorize stale releases', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { run, activate, repo, accounts, members } = setup(t);
  const people = Array.from({ length: 60 }, (_, i) => 'did:plc:reader' + i);
  await activate([], [{ name: 'People', subjects: people }]);
  await run('apply');
  for (const did of people) members.add(did + 'x');
  await run('imports', 'snapshot', 'disabled', uri);
  const original = repo.snapshot.bind(repo);
  let reads = 0;
  repo.snapshot = () => { reads++; return original(); };
  const first = await run('lists', 'inspect', 'People', '1');
  const [coverage] = await run('imports', 'coverage', '1');
  const pinned = 'snapshot=' + first.snapshotId;
  assert.equal((await run('lists', 'inspect', 'People', '2', pinned)).members.length, 25);
  assert.equal((await run('imports', 'coverage', '2', 'Source', 'snapshot=' + coverage.snapshotId))[0].missing.length, 25);
  assert.equal(reads, 2);
  assert.throws(() => accounts.inspection(second, 'members', first.snapshotId), /expired/);
  repo.manualRemove(people[0]);
  await assert.rejects(run('lists', 'release', 'People', first.revision), /changed/);
  assert.equal(repo.records.size, 59);
  t.mock.timers.tick(300_001);
  await assert.rejects(run('lists', 'inspect', 'People', '2', pinned), /expired/);
});

test('prune checks every reviewed addition and removal before the first write', async t => {
  const { run, activate, repo } = setup(t);
  await activate([{ name: 'Old', subjects: [target] }]);
  await run('apply');
  await activate([rule]);
  let users = [second];
  t.mock.method(globalThis, 'fetch', async () => likes(...users));
  const first = await run('prune', 'preview');
  users = [author];
  await assert.rejects(run('prune', 'apply', first.revision), /Review/);
  assert.deepEqual([...repo.snapshot().subjects], [target]);
  const next = await run('prune', 'preview');
  await run('prune', 'apply', next.revision);
  assert.deepEqual([...repo.snapshot().subjects], [author]);
});

test('manual stop checks the account and run, finishes the in-flight write and leaves the schedule on', async t => {
  const { accounts, repo, activate } = setup(t);
  await activate([{ name: 'Batch', subjects: [target, second] }]);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const create = repo.create.bind(repo);
  repo.create = async (...args) => { entered.resolve(); await resume.promise; return create(...args); };
  const app = createHostedApp({ origin: 'https://test.example', store: { accounts, admitted: () => true }, oauth: {},
    run: (args, options) => runCommand(args, { ...options, makePds: () => repo }) });
  t.after(() => app.closeEvents());
  const admin = (...args) => app.admin({ did: owner, args });
  const [{ runId }] = await admin('apply', '--background');
  await entered.promise;
  await assert.rejects(app.admin({ did: second, args: ['stop', runId] }), /no longer active/);
  const stopping = admin('stop', runId);
  resume.resolve();
  const [progress] = await stopping;
  assert.equal(progress.lastRun.status, 'stopped');
  assert.equal(progress.paused, false);
  assert.equal(repo.records.size, 1);
  await assert.rejects(admin('stop', runId), /no longer active/);
});

test('overlapping recovery passes stay bounded and drain every due account', async t => {
  let active = 0, peak = 0;
  const completed = new Set();
  const gate = Promise.withResolvers();
  const accounts = { config: () => ({}), dueAccounts: () => Array.from({ length: 12 }, (_, i) => 'did:plc:a' + i) };
  const app = createHostedApp({ origin: 'https://test.example', store: { accounts, admitted: () => true },
    oauth: { hasGrant: async () => true }, run: async (_, { expectedAccount }) => {
      peak = Math.max(peak, ++active);
      await gate.promise;
      active--;
      completed.add(expectedAccount);
    } });
  t.after(() => app.closeEvents());
  const pass = app.recover();
  await setImmediate();
  const secondPass = app.recover();
  gate.resolve();
  await Promise.all([pass, secondPass]);
  assert.equal(peak, 4);
  assert.equal(completed.size, 12);
});
