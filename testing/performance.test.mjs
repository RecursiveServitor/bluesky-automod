import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { matches } from '../pds.mjs';
import { normalizePolicy } from '../policy.mjs';
import { accountStore } from '../state.mjs';
import { fixture, owner, target } from './fixture.mjs';

const other = 'did:plc:other';
const posts = Array.from({ length: 10 }, (_, i) => 'at://' + owner + '/app.bsky.feed.post/' + i);

test('public reads overlap within a fixed bound and preserve source order and deduplication', async () => {
  const calls = [];
  let active = 0, peak = 0;
  const gate = Promise.withResolvers();
  const unavailable = [];
  const rules = [{ name: 'First', likesOf: posts }, { name: 'Second', likesOf: posts.slice(0, 2) },
    { name: 'Disabled', list: 'Off', likesOf: ['never'] }];
  const reading = matches({ rules, lists: [{ name: 'Off', enabled: false, subjects: [], includes: [] }] },
    async post => {
      calls.push(post);
      peak = Math.max(peak, ++active);
      if (post === posts[0]) await gate.promise;
      active--;
      if (post === posts[1]) throw new Error('Unavailable');
      return [target];
    }, { onUnavailable: row => unavailable.push(row.rule) });
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const evidence = await reading;
  assert.ok(peak >= 2 && peak <= 4);
  assert.deepEqual(calls, posts);
  assert.deepEqual(unavailable, ['First', 'Second']);
  assert.deepEqual(evidence.get(target).map(row => row.post), [...posts.filter(post => post !== posts[1]), posts[0]]);
});

test('public reads stop scheduling after cancellation and drain active requests before returning', async () => {
  const controller = new AbortController();
  const gate = Promise.withResolvers();
  let active = 0, calls = 0;
  const work = matches({ rules: [{ name: 'Post', likesOf: posts }] }, async () => {
    calls++;
    active++;
    await gate.promise;
    active--;
    return [];
  }, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('Stopped'));
  gate.resolve();
  await assert.rejects(work, /Stopped/);
  assert.equal(calls, 4);
  assert.equal(active, 0);
});

test('concurrent handle normalization shares aliases and retains first occurrence order', async () => {
  const calls = [];
  const gate = Promise.withResolvers();
  const policy = normalizePolicy({ accountDid: owner, pds: 'https://test.example' },
    { rules: [{ name: 'Handles', subjects: ['@A.test', 'b.test', 'a.test', 'B.test'] }] },
    async handle => {
      calls.push(handle);
      if (handle === '@A.test') { await gate.promise; return target; }
      return other;
    });
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  assert.deepEqual((await policy).rules[0].subjects, [target, other]);
  assert.deepEqual(calls, ['@A.test', 'b.test']);
});

test('small submissions and rule previews only decode their own ownership rows', async t => {
  const { accounts, run, repo, command } = fixture(t);
  const { state, save } = accounts.load(owner);
  state.entries[other] = { kind: 'held', reason: 'Unrelated' };
  state.mutes[other] = { kind: 'held', reason: 'Manual mute' };
  state.entries[target] = { kind: 'held', reason: 'Never block' };
  save();
  const load = accounts.load;
  const loaded = [];
  t.mock.method(accounts, 'load', (did, options) => {
    const view = load(did, options);
    loaded.push(Object.keys(view.state.entries));
    return view;
  });
  const result = await command(['submit', '-'], { dids: [target] });
  assert.equal(result.held, 1);
  assert.deepEqual(loaded, [[target]]);
  const preview = await command(['rules', 'preview', '-', 'rule=R'], { rules: [{ name: 'R', subjects: [target] }] });
  assert.equal(preview.plan[0].action, 'hold');
  assert.equal(preview.previewId, undefined);
  assert.deepEqual(loaded.at(-1), []);
  assert.equal((await run('history', other)).entries[0].mute.reason, 'Manual mute');
  assert.equal(repo.records.size, 0);
});

test('selective checkpoints preserve independent scopes across rollback, replacement and deletion', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = accountStore(db);
  store.importAccount(owner, '{}', { entries: { [target]: { kind: 'held', mute: { kind: 'held' } },
    [other]: { kind: 'external' } } });
  store.importAccount(other, '{}', { entries: { [target]: { kind: 'external' } } });
  const { state, save } = store.load(owner, { trackReplacements: true });
  delete state.entries[target];
  state.mutes[target] = { kind: 'external', mask: 1 };
  state.entries[other] = { kind: 'held' };
  state.history = [{ did: target, action: 'held' }];
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON state_events BEGIN SELECT RAISE(ABORT,'rollback'); END");
  assert.throws(() => save(), /rollback/);
  assert.equal(store.load(owner).state.entries[target].kind, 'held');
  db.exec('DROP TRIGGER fail');
  save(target);
  assert.equal(store.load(owner).state.entries[other].kind, 'external');
  save();
  const stored = store.ownership(owner, [target, other]);
  assert.deepEqual(stored, { entries: { [other]: { kind: 'held' } }, mutes: { [target]: { kind: 'external', mask: 1 } } });
  assert.equal(store.load(other).state.entries[target].kind, 'external');
  assert.equal(store.history(owner).length, 1);
});

test('pending summaries avoid reading frozen plans until expanded and respect account and revision', async t => {
  const { accounts, run, preview } = fixture(t);
  const id = await preview();
  await run('rules', 'queue', id);
  const revision = accounts.preview(owner, id).editRevision;
  assert.equal(accounts.pendingCount(other, revision), 0);
  assert.equal(accounts.pendingCount(owner, 'different'), 0);
  assert.equal((await run('rules', 'status')).pending, 1);
  const read = t.mock.method(accounts, 'preview');
  assert.equal((await run('history', 'page')).interruptedBatches[0].candidates.total, 1);
  assert.equal(read.mock.callCount(), 0);
  assert.equal((await run('history', 'page', 'batch=' + id)).interruptedBatches[0].remaining[0].did, target);
  assert.equal(read.mock.callCount(), 1);
  await run('rules', 'discard', id);
  assert.equal((await run('rules', 'status')).pending, 0);
});

test('cached history rechecks ownership, pins the original window and isolates account filters', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = accountStore(db);
  const provenance = { run: 'shared' };
  const entry = { kind: 'owned', provenance };
  const event = { action: 'blocked', did: target, provenance };
  store.importAccount(owner, '{}', { entries: { [target]: entry }, history: [event] });
  store.importAccount(other, '{}', { history: [{ ...event, did: owner }] });
  const page = (did, extra) => store.historyPage(did, { group: 'runs', ...extra });
  assert.deepEqual(page(owner).undoableRuns, ['shared']);
  assert.equal(page(other).events[0].did, owner);
  const { state, save } = store.load(owner);
  delete state.entries[target];
  state.history = [{ ...event, did: other }];
  save();
  const pinned = page(owner, { through: 1 });
  assert.equal(pinned.events[0].group.blocked, 1);
  assert.deepEqual(pinned.undoableRuns, []);
  assert.equal(page(owner).events[0].group.blocked, 2);
  assert.equal(page(owner, { account: other }).events[0].did, other);
});

test('saved membership pages read sorted slices and expire together', async t => {
  const { command, run, accounts } = fixture(t);
  const people = Array.from({ length: 66 }, (_, i) => 'did:plc:user' + String(i).padStart(3, '0'));
  await command(['rules', 'activate', '-'], { rules: [], lists: [{ name: 'Group', subjects: people.toReversed() }] });
  const first = await run('lists', 'inspect', 'Group', '1');
  const read = page => run('lists', 'inspect', 'Group', page, 'snapshot=' + first.snapshotId);
  assert.deepEqual(first.members.map(row => row.did), people.slice(0, 25));
  assert.deepEqual((await read('2')).members.map(row => row.did), people.slice(25, 50));
  assert.deepEqual((await read('999')).members.map(row => row.did), people.slice(50));
  assert.throws(() => accounts.inspection(other, 'members', first.snapshotId, 2), /expired/);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  db.exec('PRAGMA foreign_keys=ON');
  const store = accountStore(db);
  store.importAccount(owner, '{}');
  store.rememberInspection(owner, 'members', { members: people });
  const counts = () => db.prepare('SELECT count(*) AS n FROM state_member_pages').get().n;
  assert.equal(counts(), 3);
  t.mock.timers.tick(300_001);
  store.expirePreviews();
  assert.equal(counts(), 0);
});

test('queue scans select each due account once and ignore delayed, suspended, paused and unapproved work', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = accountStore(db);
  const revision = 'policy';
  const jobs = [...Array(5)].map((_, i) => ({ id: 'j' + i, runId: 'r' + i, plan: [], editRevision: revision }));
  jobs[2].retryAt = new Date(Date.now() + 60_000).toISOString();
  jobs[3].suspended = 'authorization';
  delete jobs[4].runId;
  const previews = Object.fromEntries(jobs.map(job => [job.id, job]));
  store.importAccount(owner, '{}', { previews });
  store.importAccount(other, '{}', { paused: true, previews });
  assert.deepEqual(store.dueAccounts(), [owner]);
  assert.equal(store.pendingCount(owner, revision), 4);
  assert.deepEqual(store.pendingJobs(owner, revision).map(job => job.id), ['j3', 'j2', 'j1', 'j0']);
  const { state, save } = store.load(owner, { includePreviews: true });
  delete state.previews.j0;
  delete state.previews.j1;
  save();
  assert.deepEqual(store.dueAccounts(), []);
});

test('stop inside the first page of a twelve-page like scan prevents every later request', async t => {
  const stop = new AbortController();
  const reason = new Error('Stopped');
  let calls = 0, unavailable = 0, firstSignal;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.pathname, '/xrpc/app.bsky.feed.getLikes');
    calls++;
    if (calls === 1) {
      firstSignal = init.signal;
      stop.abort(reason);
    }
    return Response.json({ likes: [{ actor: { did: target } }], ...(calls < 12 && { cursor: String(calls) }) });
  });
  await assert.rejects(matches({ rules: [{ name: 'Scan', likesOf: [posts[0]] }] }, undefined,
    { signal: stop.signal, onUnavailable: () => unavailable++ }), error => error === reason);
  assert.equal(firstSignal.reason, reason);
  assert.equal(unavailable, 0);
  assert.equal(calls, 1);
});

test('stopping a scan aborts every pending source and does not start more', async t => {
  const stop = new AbortController();
  const reason = new Error('Stopped');
  let calls = 0, drained = 0;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    calls++;
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        drained++;
        reject(new Error('Transport cancelled'));
      }, { once: true });
    });
  });
  const result = matches({ rules: [{ name: 'Scan', likesOf: posts }] }, undefined, { signal: stop.signal });
  assert.equal(calls, 4);
  stop.abort(reason);
  await assert.rejects(result, error => error === reason);
  assert.equal(drained, 4);
});
