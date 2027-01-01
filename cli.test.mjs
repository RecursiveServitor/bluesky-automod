import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const account = 'did:plc:owner';
const manual = 'did:plc:manual';
const automated = 'did:plc:automated';
const collection = 'app.bsky.graph.block';
const launcher = fileURLToPath(new URL('./automod', import.meta.url));

function installMock(applyBatch) {
  if (process.env.AUTOMOD_TEST_WARNING) console.error('Test runtime warning before CLI output.');
  globalThis.fetch = async (url, options) => {
    const { readFileSync, writeFileSync } = await import('node:fs');
    const assert = (await import('node:assert/strict')).default;
    const path = process.env.AUTOMOD_TEST_REPO;
    const repo = JSON.parse(readFileSync(path, 'utf8'));
    const method = url.pathname.split('/').at(-1);
    const respond = (body, status = 200) => Response.json(body, { status });
    if (method === 'app.bsky.actor.getProfile') {
      assert.equal(url.origin, 'https://public.api.bsky.app');
      const handle = url.searchParams.get('actor');
      assert.ok(repo.handles[handle]);
      return respond({ did: repo.handles[handle], handle });
    }
    if (method === 'app.bsky.feed.getLikes') {
      assert.equal(url.origin, 'https://public.api.bsky.app');
      assert.equal(url.searchParams.get('uri'), repo.post);
      return respond({ likes: repo.likers.map(did => ({ actor: { did } })) });
    }
    assert.equal(url.origin, 'https://test-pds.example');

    if (method === 'com.atproto.sync.getLatestCommit') {
      assert.equal(url.searchParams.get('did'), repo.account);
      return respond({ cid: repo.commit });
    }
    if (method === 'com.atproto.repo.listRecords') {
      const type = url.searchParams.get('collection');
      if (repo.lists && type !== repo.collection) {
        assert.ok(['app.bsky.graph.list', 'app.bsky.graph.listitem'].includes(type));
        const base = 'at://' + repo.account + '/app.bsky.graph.list';
        const rows = Object.entries(repo.lists);
        return respond({ records: type === 'app.bsky.graph.list'
          ? rows.map(([name]) => ({ uri: base + '/' + name, value: { $type: type, name, purpose: 'app.bsky.graph.defs#modlist' } }))
          : rows.flatMap(([name, dids]) => dids.map((subject, i) => ({ uri: base + 'item/' + name + i,
            value: { $type: type, list: base + '/' + name, subject } }))) });
      }
      assert.equal(url.searchParams.get('collection'), repo.collection);
      assert.equal(url.searchParams.get('repo'), repo.account);
      if (repo.failInventory) return respond({ error: 'Unavailable' }, 503);
      return respond({ records: Object.values(repo.records) });
    }
    if (method === 'com.atproto.server.createSession') {
      assert.equal(JSON.parse(options.body).password, 'test-app-password');
      return respond({ did: repo.sessionDid ?? repo.account, accessJwt: 'access', refreshJwt: 'refresh' });
    }

    assert.equal(options.headers.authorization, 'Bearer access');
    if (method.startsWith('app.bsky.')) {
      assert.equal(options.headers['atproto-proxy'], 'did:web:api.bsky.app#bsky_appview');
      repo.mutes ??= {};
      if (method === 'app.bsky.actor.getProfiles') {
        const actors = url.searchParams.getAll('actors');
        assert.ok(actors.length > 0 && actors.length <= 25);
        return respond({ profiles: actors.map(did => ({ did, viewer: repo.mutes[did] ??
          { muted: false, mutedOnlyReposts: false, mutedOnlyQuoteposts: false } })) });
      }
      const { actor, onlyReposts, onlyQuoteposts } = JSON.parse(options.body);
      if (method === 'app.bsky.graph.unmuteActor') delete repo.mutes[actor];
      else {
        assert.equal(method, 'app.bsky.graph.muteActor');
        repo.mutes[actor] = { muted: !onlyReposts && !onlyQuoteposts,
          mutedOnlyReposts: !!onlyReposts, mutedOnlyQuoteposts: !!onlyQuoteposts };
      }
      writeFileSync(path, JSON.stringify(repo));
      return new Response(null, { status: 204 });
    }
    const body = JSON.parse(options.body);
    assert.equal(body.repo, repo.account);
    assert.equal(body.swapCommit, repo.commit);
    if (method === 'com.atproto.repo.applyWrites') {
      const batch = applyBatch(Object.entries(repo.records), body, repo.commit + '-batch');
      repo.records = Object.fromEntries(batch.records);
      repo.commit = batch.response.commit.cid;
      writeFileSync(path, JSON.stringify(repo));
      if (repo.disconnectOnCreate && body.writes.some(write => write.value)) {
        throw new Error('test disconnected after remote create');
      }
      return respond(batch.response);
    }
    assert.equal(body.collection, repo.collection);
    const uri = 'at://' + repo.account + '/' + repo.collection + '/' + body.rkey;
    if (method === 'com.atproto.repo.createRecord') {
      assert.equal(repo.records[uri], undefined);
      assert.deepEqual(Object.keys(body.record).sort(), ['$type', 'createdAt', 'subject']);
      repo.records[uri] = { uri, cid: 'created-cid', value: body.record };
      repo.commit += '-create';
      writeFileSync(path, JSON.stringify(repo));
      if (repo.disconnectOnCreate) throw new Error('test disconnected after remote create');
      return respond({ uri, cid: 'created-cid', commit: { cid: repo.commit } });
    }
    if (method === 'com.atproto.repo.deleteRecord') {
      assert.equal(body.swapRecord, repo.records[uri]?.cid);
      delete repo.records[uri];
      repo.commit += '-delete';
      writeFileSync(path, JSON.stringify(repo));
      return respond({ commit: { cid: repo.commit } });
    }
    throw new Error('Unexpected mocked endpoint ' + method);
  };
}

function fixture(t, options = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'bluesky-automod-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const configPath = join(temp, 'rules.json');
  const repositoryPath = join(temp, 'mock-repo.json');
  const preload = join(temp, 'mock.mjs');
  const stateDir = join(temp, 'state');
  const manualUri = 'at://' + account + '/' + collection + '/3jzfcijpj2z2a';
  const batchMock = new URL('./testing/batched-repository.mjs', import.meta.url);
  writeFileSync(preload, `import { applyBatch } from '${batchMock}';\n(${installMock})(applyBatch)`);
  writeFileSync(repositoryPath, JSON.stringify({
    account, collection, commit: 'initial', ...options,
    records: { [manualUri]: {
      uri: manualUri, cid: 'manual-cid',
      value: { $type: collection, subject: manual, createdAt: '2026-12-27T00:00:00.000Z' },
    } },
  }));
  function configure(rules) {
    writeFileSync(configPath, JSON.stringify({ accountDid: account, pds: 'https://test-pds.example', rules }));
  }
  const env = {
    ...process.env, NODE_OPTIONS: '--import=' + preload, AUTOMOD_TEST_REPO: repositoryPath,
    BSKY_AUTOMOD_STATE_DIR: stateDir, BSKY_AUTOMOD_APP_PASSWORD: 'test-app-password',
  };
  function run(...args) {
    return spawnSync(launcher, ['--config', configPath, ...args], { encoding: 'utf8', env });
  }
  return { configPath, stateDir, repositoryPath, manualUri, env, configure, run };
}

function plan(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function stored(stateDir, sql) {
  const db = new DatabaseSync(join(stateDir, 'state.sqlite3'), { readOnly: true });
  try {
    return db.prepare(sql).get();
  } finally {
    db.close();
  }
}

test('standalone CLI uses private viewer scopes across restarts and leaves manual and list mutes untouched', t => {
  const prior = { muted: false, mutedOnlyReposts: true, mutedOnlyQuoteposts: false };
  const hidden = { muted: true, mutedByList: { name: 'External' } };
  const { run, configure, repositoryPath } = fixture(t, { mutes: { [automated]: prior, 'did:plc:hidden': hidden } });
  const read = () => JSON.parse(readFileSync(repositoryPath, 'utf8'));
  const subjects = [automated, 'did:plc:hidden', manual, ...Array.from({ length: 26 }, (_, i) => 'did:plc:t' + i)];
  configure([{ name: 'Quiet', subjects, action: 'mute-quotes' }]);
  assert.equal(plan(run('plan')).filter(row => row.action === 'create').length, 27);
  assert.deepEqual(read().mutes[automated], prior);
  plan(run('apply'));
  assert.deepEqual(read().mutes[automated], { ...prior, mutedOnlyQuoteposts: true });
  assert.equal(read().mutes[manual], undefined);
  assert.deepEqual(read().mutes['did:plc:hidden'], hidden);
  assert.equal(Object.keys(read().records).length, 1);
  assert.equal(plan(run('history', automated))[0].entries[0].mute.kind, 'owned');
  plan(run('release-mute', automated));
  assert.deepEqual(read().mutes[automated], prior);
  configure([]);
  plan(run('apply', '--prune'));
  assert.deepEqual(read().mutes, { [automated]: prior, 'did:plc:hidden': hidden });
});

test('missing private scope fields cannot be mistaken for an unmuted account', t => {
  const { run, configure } = fixture(t, { mutes: { [automated]: { muted: false } } });
  configure([{ name: 'Quiet', subjects: [automated], action: 'mute' }]);
  assert.match(run('apply').stderr, /did not return scoped mute settings/);
  assert.equal(plan(run('history'))[0].entries.length, 0);
});

test('import inspection is frozen, paged, searchable and skips accounts across selected mirrors', t => {
  const people = Array.from({ length: 52 }, (_, i) => 'did:plc:user' + String(i).padStart(2, '0'));
  const { configure, run, repositoryPath } = fixture(t, { handles: { 'first.example': people[0] },
    lists: { One: people, Two: [people[1], manual] } });
  configure([]);
  const command = (...args) => plan(run('imports', ...args))[0];
  const preview = command('preview', 'all');
  const id = preview.previewId;
  assert.equal(preview.accounts.members.length, 25);
  const repo = JSON.parse(readFileSync(repositoryPath, 'utf8'));
  repo.lists = { One: [], Two: [people[0]] };
  writeFileSync(repositoryPath, JSON.stringify(repo));
  const inspect = (...args) => command('inspect', id, ...args);
  assert.equal(inspect('@first.example').members[0].did, people[0]);
  assert.deepEqual(inspect('overlap').members[0].lists, ['One', 'Two']);
  assert.deepEqual([1, 2, 3].flatMap(n => inspect('create', String(n)).members.map(row => row.did)), people);
  assert.notEqual(run('imports', 'mirror', id, 'except', '--help-me').status, 0);
  const saved = command('mirror', 'disabled', id, 'except', ...people, people[0]);
  assert.equal(saved.exceptions, 52);
  assert.deepEqual(saved.lists.map(row => row.count), [0, 1]);
  assert.deepEqual(command('exceptions', 'Two', '3').subjects, people.slice(50));
  assert.deepEqual(command('sync').map(row => row.count), [0, 0]);
  repo.lists.One = people;
  writeFileSync(repositoryPath, JSON.stringify(repo));
  assert.deepEqual(command('sync').map(row => row.count), [0, 0]);
  assert.equal(command('restore', 'Two', people[0]).count, 1);
  assert.equal(command('disconnect', 'One').exceptions, 52);
  assert.equal(command('restore', 'One', people[0]).count, 1);
  assert.deepEqual(command('verify').map(row => row.missing), [[people[0]], [people[0]]]);
  assert.deepEqual(plan(run('history'))[0].events, []);
});

test('CLI imports survive restarts, disabled imports stay inactive and mirror disconnection is permanent', t => {
  const { configure, run, repositoryPath } = fixture(t, { handles: { 'owner.example': account },
    lists: { One: [automated, manual], Two: ['did:plc:other'] } });
  configure([]);
  const command = (...args) => plan(run('imports', ...args))[0];
  assert.equal(command('discover').length, 2);
  const preview = command('preview', 'https://bsky.app/profile/owner.example/lists/One');
  assert.equal(preview.existing, 1);
  assert.equal(preview.creates, 1);
  assert.equal(command('snapshot', 'disabled', preview.previewId).queued, 0);
  const job = command('mirror', 'all');
  assert.equal(job.skipped.length, 1);
  assert.equal(job.queued, 1);
  plan(run('recover'));
  const [first, second] = command('verify');
  assert.deepEqual(first.missing, [automated]);
  assert.equal(second.verified, true);
  const repo = JSON.parse(readFileSync(repositoryPath, 'utf8'));
  repo.lists = { Two: [manual] };
  writeFileSync(repositoryPath, JSON.stringify(repo));
  assert.equal(command('sync')[0].removed, 1);
  assert.equal(command('disconnect', 'Two').mode, 'snapshot');
  assert.equal(command('remove', 'One', automated).count, 1);
  plan(run('tick'));
  assert.deepEqual(command().map(row => row.mode), ['snapshot', 'snapshot']);
  assert.equal(plan(run('history', automated))[0].entries.length, 0);
  assert.equal(Object.keys(JSON.parse(readFileSync(repositoryPath, 'utf8')).records).length, 2);
});

test('CLI recovers a lost create response, then prunes only its own record', t => {
  const { configPath, stateDir, repositoryPath, manualUri, configure, run } = fixture(t, { disconnectOnCreate: true });

  configure([{ name: 'Private reason', subjects: [manual, automated] }]);
  assert.deepEqual(plan(run('plan')).map(row => row.action), ['create', 'existing']);
  assert.throws(() => readFileSync(join(stateDir, account + '.json')), { code: 'ENOENT' });
  assert.equal(stored(stateDir, 'SELECT count(*) AS total FROM state_entries').total, 0);
  const interrupted = run('apply');
  assert.equal(interrupted.status, 1);
  assert.match(interrupted.stderr, /disconnected/);
  const remote = JSON.parse(readFileSync(repositoryPath, 'utf8'));
  assert.equal(Object.keys(remote.records).length, 2);
  assert.ok(!JSON.stringify(remote).includes('Private reason'));
  assert.deepEqual(plan(run('apply')).map(row => row.action), ['owned', 'existing']);

  configure([]);
  assert.deepEqual(plan(run('plan', '--prune')).map(row => row.action), ['delete']);
  assert.deepEqual(plan(run('apply', '--prune')).map(row => row.action ?? row.applied), ['delete', 'delete']);
  const remaining = JSON.parse(readFileSync(repositoryPath, 'utf8'));
  assert.deepEqual(Object.keys(remaining.records), [manualUri]);
});

test('CLI retains its ownership checkpoint when a repository read fails during pruning', t => {
  const { repositoryPath, configure, run, manualUri } = fixture(t);
  configure([{ name: 'Temporary rule', subjects: [automated] }]);
  plan(run('apply'));
  const before = plan(run('history'))[0];
  const repo = JSON.parse(readFileSync(repositoryPath, 'utf8'));
  repo.failInventory = true;
  writeFileSync(repositoryPath, JSON.stringify(repo));
  configure([]);
  const failure = run('apply', '--prune');
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /listRecords returned HTTP 503/);
  const failed = plan(run('history'))[0];
  assert.equal(failed.lastRun.status, 'failed');
  assert.deepEqual(failed.entries, before.entries);
  assert.deepEqual(failed.events, before.events);
  assert.deepEqual(JSON.parse(readFileSync(repositoryPath, 'utf8')), repo);

  delete repo.failInventory;
  writeFileSync(repositoryPath, JSON.stringify(repo));
  plan(run('apply', '--prune'));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(repositoryPath, 'utf8')).records), [manualUri]);
});

test('CLI refuses a session for another account before staging or creating a block', t => {
  const { repositoryPath, configure, run, manualUri } = fixture(t, { sessionDid: 'did:plc:other' });
  configure([{ name: 'Private rule', subjects: [automated] }]);
  const attempt = run('apply');
  assert.equal(attempt.status, 1);
  assert.match(attempt.stderr, /did not return a session for the configured DID/);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(repositoryPath, 'utf8')).records), [manualUri]);
  const history = plan(run('history'))[0];
  assert.deepEqual(history.entries, []);
  assert.deepEqual(history.events, []);
  assert.equal(history.lastRun.status, 'failed');
});

test('dashboard and CLI share private rules, scheduled pause, and block history', { timeout: 20_000 }, async t => {
  const postKey = '3jzfcijpj2z2a';
  const post = 'at://' + automated + '/app.bsky.feed.post/' + postKey;
  const { configPath, repositoryPath, manualUri, env, configure, run } = fixture(t, {
    handles: { 'manual.example': manual, 'author.example': automated },
    post, likers: [automated],
  });
  configure([]);
  const password = 'test-dashboard-password';
  const server = spawn(launcher, ['serve', '--config', configPath, '--port', '0'], {
    env: { ...env, AUTOMOD_TEST_WARNING: '1', BSKY_AUTOMOD_DASHBOARD_PASSWORD: password },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => server.kill());
  const origin = await Promise.race([
    once(server.stdout, 'data').then(([chunk]) => chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]),
    once(server, 'exit').then(() => assert.fail('The dashboard exited before listening.')),
  ]);
  assert.ok(origin);
  const authorization = 'Basic ' + Buffer.from('automod:' + password).toString('base64');
  async function request(path, body, expected = 200, requestOrigin = origin) {
    const headers = { authorization };
    if (body !== undefined) Object.assign(headers, {
      origin: requestOrigin, 'content-type': 'application/json', 'x-automod-request': '1',
    });
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, expected);
    return response.json();
  }

  const anonymous = await fetch(origin + '/api/history');
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('cache-control'), 'no-store');
  await request('/api/pause', {}, 403, 'https://other.example');
  assert.deepEqual(await request('/api/session'), { hosted: false, account });
  const [before, imports, initial] = await Promise.all([
    request('/api/rules'), request('/api/imports'), request('/api/history/page', { group: 'runs' }),
  ]);
  assert.deepEqual(imports, []);
  assert.equal(initial.paused, false);
  const draft = { ...before, rules: [{
    name: 'Private rule', subjects: ['@manual.example'],
    likesOf: ['https://bsky.app/profile/author.example/post/' + postKey],
  }] };
  const preview = await request('/api/rules/preview', draft);
  assert.deepEqual(preview.plan.map(item => item.action), ['create', 'existing']);
  assert.deepEqual(preview.policy.rules[0].likesOf, [post]);
  assert.deepEqual((await request('/api/rules')).rules, []);

  await request('/api/pause', {});
  assert.equal(plan(run('tick'))[0].action, 'skipped');
  await request('/api/unpause', {});
  await request('/api/apply', {});
  assert.deepEqual((await request('/api/history')).events, []);
  await request('/api/rules/once', { id: preview.previewId });
  assert.deepEqual((await request('/api/rules')).rules, []);
  const after = await request('/api/rules/activate', draft);
  assert.match((await request('/api/rules/activate', draft, 409)).error, /^Rules have changed\./);
  assert.deepEqual(after, plan(run('rules', 'show'))[0]);
  const blocked = await request('/api/history');
  const found = await request('/api/history/page', { account: '@author.example' });
  assert.equal(found.subject, automated);
  assert.deepEqual(found, plan(run('history', 'page', 'account=' + automated))[0]);
  assert.deepEqual(found.events, blocked.events.filter(event => event.did === automated));
  assert.deepEqual(found.entries, blocked.entries.filter(entry => entry.did === automated));
  assert.deepEqual(found.undoableRuns, [blocked.lastRun.id]);
  for (const query of [{ changes: 0 }, { changes: [1, 2] }, { through: -1 }, { tracked: 1.5 }, { account: '--help' },
    { candidates: 1 }, { batch: 'bad' }, { '--config': 'other' }, { account: 'https://other.example' }]) {
    await request('/api/history/page', query, 400);
  }
  assert.equal(blocked.lastRun.status, 'complete');
  assert.ok(blocked.events.some(event => event.did === automated && event.action === 'blocked' &&
    event.rules[0] === 'Private rule' && event.provenance.evidence[0].post === post &&
    event.provenance.run === blocked.lastRun.id));
  await request('/api/release', { did: manual }, 422);
  await request('/api/undo', { id: blocked.lastRun.id });
  const remaining = JSON.parse(readFileSync(repositoryPath, 'utf8'));
  assert.deepEqual(Object.keys(remaining.records), [manualUri]);
  const released = await request('/api/history?did=' + automated);
  assert.deepEqual((await request('/api/history/page', {})).undoableRuns, []);
  assert.equal(released.entries[0].kind, 'held');
  assert.equal(released.events[0].action, 'released');
  assert.deepEqual(released, plan(run('history', automated))[0]);
  plan(run('resume', automated));
  assert.deepEqual((await request('/api/history?did=' + automated)).entries, []);
});

test('one-time approval uses the reviewed accounts and undo leaves later runs alone', t => {
  const later = 'did:plc:later';
  const post = 'at://' + manual + '/app.bsky.feed.post/3jzfcijpj2z2a';
  const { configPath, repositoryPath, configure, run } = fixture(t, { post, likers: [automated, account] });
  const subjects = () => Object.values(JSON.parse(readFileSync(repositoryPath, 'utf8')).records)
    .map(record => record.value.subject).sort();
  configure([]);
  const policyPath = configPath + '.edit';
  const [blank] = plan(run('rules', 'show'));
  const edited = { ...blank, rules: [{ name: 'Private post', likesOf: [post] }] };
  writeFileSync(policyPath, JSON.stringify(edited));
  const [preview] = plan(run('rules', 'preview', policyPath));
  assert.ok(preview.plan.some(row => row.did === account && row.action === 'allowed'));
  const repository = JSON.parse(readFileSync(repositoryPath, 'utf8'));
  repository.likers.push(later);
  writeFileSync(repositoryPath, JSON.stringify(repository));

  plan(run('rules', 'once', preview.previewId));
  const [first] = plan(run('history'));
  assert.deepEqual(subjects(), [automated, manual]);
  assert.equal(run('rules', 'once', preview.previewId).status, 1);
  assert.deepEqual(plan(run('rules', 'active'))[0].rules, []);

  const [stale] = plan(run('rules', 'preview', policyPath));
  assert.ok(stale.previewId);
  writeFileSync(policyPath, JSON.stringify({ ...blank, rules: [{ name: 'Different policy', subjects: [later] }] }));
  plan(run('rules', 'activate', policyPath));
  assert.equal(run('rules', 'once', stale.previewId).status, 1);
  plan(run('tick'));
  assert.deepEqual(subjects(), [automated, later, manual]);
  plan(run('undo', first.lastRun.id));
  assert.deepEqual(subjects(), [later, manual]);
  assert.equal(plan(run('history', automated))[0].entries[0].kind, 'held');
});

test('Block once resumes the frozen batch after a lost response and keeps one undo across attempts', t => {
  const third = 'did:plc:third';
  const likers = [automated, ...Array.from({ length: 399 }, (_, i) => 'did:plc:member' + i), third].sort();
  const post = 'at://' + manual + '/app.bsky.feed.post/3jzfcijpj2z2a';
  const { configPath, repositoryPath, configure, run, manualUri } = fixture(t, {
    post, likers, disconnectOnCreate: true,
  });
  configure([]);
  const edit = configPath + '.edit';
  writeFileSync(edit, JSON.stringify({ rules: [{ name: 'Frozen', likesOf: [post] }], allow: [] }));
  const [{ previewId }] = plan(run('rules', 'preview', edit));
  const attempt = () => run('rules', 'once', previewId);
  assert.match(attempt().stderr, /disconnected after remote create/);
  const [interrupted] = plan(run('history'));
  const runId = interrupted.lastRun.id;
  assert.equal(interrupted.interruptedBatches[0].runId, runId);
  assert.equal(interrupted.interruptedBatches[0].previewId, previewId);
  assert.equal(interrupted.interruptedBatches[0].remaining.length, likers.length);

  // The next attempt recovers 200 creates and loses the second batch response.
  assert.match(attempt().stderr, /disconnected after remote create/);
  plan(run('release', automated));
  plan(run('resume', automated));
  plan(run('tick'));
  const [check] = plan(run('history'));
  assert.notEqual(check.lastRun.id, runId);
  // The scheduled check already confirmed the second batch, without applying the preview.
  assert.deepEqual(check.interruptedBatches[0].remaining.map(row => row.did), [third]);
  const repo = JSON.parse(readFileSync(repositoryPath, 'utf8'));
  repo.disconnectOnCreate = false;
  repo.likers = ['did:plc:late'];
  writeFileSync(repositoryPath, JSON.stringify(repo));
  assert.deepEqual(plan(attempt()).filter(row => row.applied).map(row => row.did), [third]);
  const [after] = plan(run('history'));
  assert.equal(after.lastRun.id, runId);
  assert.equal(after.lastRun.status, 'complete');
  assert.deepEqual(after.interruptedBatches, []);
  const events = after.events.filter(event => event.action === 'blocked');
  assert.deepEqual(events.map(event => event.did), [...likers].reverse());
  assert.ok(events.every(event => event.provenance.run === runId && event.provenance.evidence[0].post === post));
  assert.equal(attempt().status, 1);
  plan(run('undo', runId));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(repositoryPath, 'utf8')).records), [manualUri]);
});

test('undo of an interrupted Block once run also retires the remaining preview', t => {
  const { configPath, configure, run, repositoryPath, manualUri } = fixture(t, { disconnectOnCreate: true });
  configure([{ name: 'Subjects', subjects: [automated, 'did:plc:second'] }]);
  const edit = configPath + '.edit';
  writeFileSync(edit, JSON.stringify(plan(run('rules', 'show'))[0]));
  const [{ previewId }] = plan(run('rules', 'preview', edit));
  assert.equal(run('rules', 'once', previewId).status, 1);
  const [{ lastRun }] = plan(run('history'));
  plan(run('undo', lastRun.id));
  assert.deepEqual(plan(run('history'))[0].interruptedBatches, []);
  assert.equal(run('rules', 'once', previewId).status, 1);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(repositoryPath, 'utf8')).records), [manualUri]);
});

test('upgrading imports active rules and archives a differing legacy draft in SQLite', t => {
  const { configPath, configure, run, stateDir, repositoryPath, manualUri } = fixture(t);
  configure([]);
  plan(run('rules', 'show'));
  const activePolicy = { allow: [], rules: [{ name: 'Active policy', subjects: [manual] }] };
  const legacyDraft = { allow: [], rules: [{ name: 'Unfinished edits', subjects: [automated] }] };
  const olderDraft = { allow: [manual], rules: [] };
  const ledger = join(stateDir, account + '.json');
  const archive = join(stateDir, account + '.retired-draft.json');
  const legacy = JSON.stringify({
    version: 1, account, entries: {}, activePolicy, draftPolicy: legacyDraft, draftReview: { id: 'legacy' },
  });
  writeFileSync(ledger, legacy);
  writeFileSync(archive, JSON.stringify(olderDraft));
  assert.deepEqual(plan(run('rules', 'show'))[0].rules, activePolicy.rules);
  const file = configPath + '.edit';
  writeFileSync(file, JSON.stringify(legacyDraft));
  const [preview] = plan(run('rules', 'preview', file));
  assert.ok(preview.previewId);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(repositoryPath, 'utf8')).records), [manualUri]);
  assert.equal(readFileSync(ledger, 'utf8'), legacy);
  assert.deepEqual(JSON.parse(readFileSync(archive, 'utf8')), olderDraft);
  const upgraded = JSON.parse(stored(stateDir, 'SELECT metadata FROM state_accounts').metadata);
  assert.equal(upgraded.draftPolicy, undefined);
  assert.equal(upgraded.draftReview, undefined);
  assert.deepEqual(upgraded.activePolicy, activePolicy);
  assert.deepEqual(upgraded.retiredDrafts, [olderDraft, legacyDraft]);
  assert.equal(stored(stateDir, 'SELECT count(*) AS total FROM state_entries').total, 0);
  writeFileSync(ledger, 'stale legacy data');
  assert.deepEqual(plan(run('rules', 'show'))[0].rules, activePolicy.rules);
});

test('scheduled runs apply active rules past the former limit and clear old approval checkpoints', t => {
  const { configure, run, repositoryPath, stateDir, manualUri } = fixture(t);
  const subjects = Array.from({ length: 26 }, (_, i) => 'did:plc:target' + i);
  configure([{ name: 'Large rule', subjects }]);
  const [{ activeRevision }] = plan(run('rules', 'status'));
  const ledger = join(stateDir, account + '.json');
  writeFileSync(ledger, JSON.stringify({
    version: 1, account, entries: {}, paused: true,
    pendingBatch: {
      id: '36dfa0e2-7234-4999-9b05-086e43515da5', revision: activeRevision, kind: 'batch',
      plan: subjects.map(did => ({ action: 'create', did, rules: ['Large rule'] })),
    },
  }));
  assert.equal(plan(run('tick'))[0].action, 'skipped');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(repositoryPath, 'utf8')).records), [manualUri]);
  plan(run('unpause'));
  const results = plan(run('tick'));
  assert.deepEqual(new Set(results.filter(row => row.applied === 'create').map(row => row.did)), new Set(subjects));
  assert.equal(JSON.parse(stored(stateDir, 'SELECT metadata FROM state_accounts').metadata).pendingBatch, undefined);
  assert.equal(plan(run('history'))[0].lastRun.status, 'complete');
});

test('submission retries recover an interrupted create under the original run ID', t => {
  const { configPath, configure, run, repositoryPath, manualUri } = fixture(t, { disconnectOnCreate: true });
  const input = configPath + '.dids';
  writeFileSync(input, JSON.stringify({ dids: [automated, manual], requestId: 'original-batch' }));
  configure([]);
  const lostResponse = run('submit', input);
  assert.equal(lostResponse.status, 1);
  assert.match(lostResponse.stderr, /disconnected after remote create/);
  const [before] = plan(run('history'));
  const [receipt] = plan(run('submit', input));
  assert.equal(receipt.runId, before.lastRun.id);
  assert.equal(receipt.created, 1);
  assert.equal(receipt.alreadyBlocked, 1);
  assert.equal(plan(run('history', automated))[0].events.filter(event => event.action === 'blocked').length, 1);

  const repo = JSON.parse(readFileSync(repositoryPath, 'utf8'));
  delete repo.records[manualUri];
  repo.commit = 'after-manual-delete';
  writeFileSync(repositoryPath, JSON.stringify(repo));
  plan(run('tick'));
  writeFileSync(input, JSON.stringify({ dids: [manual], requestId: 'later-batch' }));
  assert.equal(plan(run('submit', input))[0].held, 1);
  assert.equal(Object.keys(JSON.parse(readFileSync(repositoryPath, 'utf8')).records).length, 1);
});

test('standalone jobs survive process exits and disabling a list withdraws its queued candidates', t => {
  const { configPath, configure, run, repositoryPath } = fixture(t);
  configure([]);
  const draft = configPath + '.edit';
  const save = policy => writeFileSync(draft, JSON.stringify(policy));
  const later = 'did:plc:later';
  const list = 'Example List';
  save({ lists: [{ name: list, subjects: [automated] }], rules: [] });
  const [{ previewId }] = plan(run('rules', 'preview', draft));
  const [job] = plan(run('rules', 'queue', previewId));
  plan(run('pause'));
  assert.equal(plan(run('tick'))[0].action, 'skipped');
  plan(run('unpause'));
  plan(run('tick'));
  const [history] = plan(run('history'));
  assert.deepEqual(history.interruptedBatches, []);
  assert.equal(history.events[0].provenance.run, job.runId);
  assert.equal(history.events[0].provenance.evidence[0].list, list);
  assert.deepEqual(plan(run('lists')), [[]], 'Block once must not activate a private list');
  save({ lists: [{ name: list }], rules: [{ name: 'Private', list, subjects: [later] }] });
  const [next] = plan(run('rules', 'preview', draft));
  plan(run('rules', 'queue', next.previewId));
  save({ lists: [{ name: list, enabled: false }], rules: [{ name: 'Private', list, subjects: [later] }] });
  plan(run('rules', 'activate', draft));
  plan(run('recover'));
  plan(run('tick'));
  assert.deepEqual(plan(run('history'))[0].interruptedBatches, []);
  assert.deepEqual(plan(run('lists', 'why', later))[0].lists, [{ name: list, enabled: false }]);
  assert.ok(!JSON.stringify(JSON.parse(readFileSync(repositoryPath, 'utf8')).records).includes(later));
});

test('standalone progress reports phase counts separately and persists the final run metrics', t => {
  const post = 'at://' + manual + '/app.bsky.feed.post/3jzfcijpj2z2a';
  const { run, configure } = fixture(t, { post, likers: [automated, automated, manual, account] });
  configure([{ name: 'A', likesOf: [post] }, { name: 'B', likesOf: [post] }]);
  const result = run('apply', '--progress');
  const rows = plan(result);
  assert.deepEqual(rows.filter(row => row.applied).map(row => row.did), [automated]);
  const reports = result.stderr.trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const last = reports.at(-1);
  assert.equal(last.status, 'complete');
  assert.ok(reports.some(row => row.metrics.phase === 'likes'));
  assert.ok(reports.some(row => row.metrics.phase === 'blocks' && row.metrics.accounts === 2));
  assert.equal(last.metrics.posts, 1);
  assert.equal(last.metrics.postsChecked, 1);
  assert.equal(last.metrics.likes, 4);
  assert.equal(last.metrics.blockRecords, 1);
  assert.equal(last.metrics.readRequests, 4);
  assert.equal(last.metrics.writeRequests, 1);
  assert.equal(last.metrics.phase, undefined);
  for (const phase of ['likes', 'blocks', 'planning', 'writes']) assert.ok(last.metrics.phaseMs[phase] >= 0);
  assert.deepEqual(plan(run('rules', 'status'))[0].lastRun.metrics, last.metrics);
  assert.deepEqual(plan(run('history'))[0].lastRun.metrics, last.metrics);
});
