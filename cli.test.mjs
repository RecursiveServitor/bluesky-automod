import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const account = 'did:plc:owner';
const manual = 'did:plc:manual';
const automated = 'did:plc:automated';
const collection = 'app.bsky.graph.block';

function installMock() {
  globalThis.fetch = async (url, options) => {
    const { readFileSync, writeFileSync } = await import('node:fs');
    const assert = (await import('node:assert/strict')).default;
    const path = process.env.AUTOMOD_TEST_REPO;
    const repo = JSON.parse(readFileSync(path, 'utf8'));
    const method = url.pathname.split('/').at(-1);
    const respond = (body, status = 200) => Response.json(body, { status });
    assert.equal(url.origin, 'https://test-pds.example');

    if (method === 'com.atproto.sync.getLatestCommit') {
      assert.equal(url.searchParams.get('did'), repo.account);
      return respond({ cid: repo.commit });
    }
    if (method === 'com.atproto.repo.listRecords') {
      assert.equal(url.searchParams.get('collection'), repo.collection);
      assert.equal(url.searchParams.get('repo'), repo.account);
      return respond({ records: Object.values(repo.records) });
    }
    if (method === 'com.atproto.server.createSession') {
      assert.equal(JSON.parse(options.body).password, 'test-app-password');
      return respond({ did: repo.account, accessJwt: 'access', refreshJwt: 'refresh' });
    }

    assert.equal(options.headers.authorization, 'Bearer access');
    const body = JSON.parse(options.body);
    assert.equal(body.repo, repo.account);
    assert.equal(body.collection, repo.collection);
    assert.equal(body.swapCommit, repo.commit);
    const uri = 'at://' + repo.account + '/' + repo.collection + '/' + body.rkey;
    if (method === 'com.atproto.repo.createRecord') {
      assert.equal(repo.records[uri], undefined);
      assert.deepEqual(Object.keys(body.record).sort(), ['$type', 'createdAt', 'subject']);
      repo.records[uri] = { uri, cid: 'created-cid', value: body.record };
      repo.commit = 'after-create';
      writeFileSync(path, JSON.stringify(repo));
      throw new Error('test disconnected after remote create');
    }
    if (method === 'com.atproto.repo.deleteRecord') {
      assert.equal(body.swapRecord, repo.records[uri]?.cid);
      delete repo.records[uri];
      repo.commit = 'after-delete';
      writeFileSync(path, JSON.stringify(repo));
      return respond({ commit: { cid: repo.commit } });
    }
    throw new Error('Unexpected mocked endpoint ' + method);
  };
}

test('CLI recovers a lost create response, then prunes only its own record', t => {
  const temp = mkdtempSync(join(tmpdir(), 'bluesky-automod-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const configPath = join(temp, 'rules.json');
  const repositoryPath = join(temp, 'mock-repo.json');
  const preload = join(temp, 'mock.mjs');
  const stateDir = join(temp, 'state');
  const manualUri = 'at://' + account + '/' + collection + '/3jzfcijpj2z2a';
  writeFileSync(preload, '(' + installMock.toString() + ')()');
  writeFileSync(repositoryPath, JSON.stringify({
    account, collection, commit: 'initial',
    records: { [manualUri]: {
      uri: manualUri, cid: 'manual-cid',
      value: { $type: collection, subject: manual, createdAt: '2026-12-27T00:00:00.000Z' },
    } },
  }));
  function configure(rules) {
    writeFileSync(configPath, JSON.stringify({ accountDid: account, pds: 'https://test-pds.example', rules }));
  }
  function run(...args) {
    return spawnSync(fileURLToPath(new URL('./automod', import.meta.url)), ['--config', configPath, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env, NODE_OPTIONS: '--import=' + preload, AUTOMOD_TEST_REPO: repositoryPath,
        BSKY_AUTOMOD_STATE_DIR: stateDir, BSKY_AUTOMOD_APP_PASSWORD: 'test-app-password',
      },
    });
  }
  function plan(result) {
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  }

  configure([{ name: 'Private reason', subjects: [manual, automated] }]);
  assert.deepEqual(plan(run('plan')).map(row => row.action), ['create', 'existing']);
  assert.throws(() => readFileSync(join(stateDir, account + '.json')), { code: 'ENOENT' });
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
