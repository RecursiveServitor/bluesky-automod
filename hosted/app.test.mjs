import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHostedApp } from './app.mjs';
import { blockScope, hasBlockGrant, loginScope } from './oauth.mjs';
import { openStore } from './store.mjs';

const origin = 'https://automod.example';
const pds = 'https://pds.example';
const alice = 'did:plc:alice';
const bob = 'did:plc:bob';
const outsider = 'did:plc:outsider';
const target = 'did:plc:target';
const collection = 'app.bsky.graph.block';

function credential(did, scope) {
  return { tokenSet: { sub: did, scope, refresh_token: 'private-test-refresh-token' } };
}

function mockOAuth(store) {
  const states = new Map();
  const repositories = new Map([alice, bob].map(did => [did, { head: 'initial', records: new Map() }]));
  const grants = store.values('grants');
  let next = 0;
  return {
    metadata: { client_id: origin + '/oauth/client.json' },
    jwks: { keys: [{ kty: 'EC' }] },
    repositories,
    async authorize(flow, did, mode) {
      const state = String(++next);
      states.set(flow, { did, mode, state });
      return new URL('https://signin.example/authorize?state=' + state);
    },
    async callback(flow, params) {
      const { state, did, mode } = states.get(flow);
      assert.equal(state, params.get('state'));
      const subject = params.get('subject') ?? did;
      return { did: subject, credential: credential(subject, mode === 'grant' ? blockScope : loginScope) };
    },
    async acceptGrant(did, auth) {
      assert.equal(hasBlockGrant(auth, did), true);
      await grants.set(did, auth);
    },
    async disconnect(did) {
      await grants.del(did);
    },
    async hasGrant(did) {
      return !!await grants.get(did);
    },
    async resolvePds() {
      return pds;
    },
    async safeFetch(url) {
      assert.equal(url.origin, pds);
      const repo = repositories.get(url.searchParams.get('did') ?? url.searchParams.get('repo'));
      if (url.pathname.endsWith('.getLatestCommit')) return Response.json({ cid: repo.head });
      if (url.pathname.endsWith('.listRecords')) return Response.json({ records: [...repo.records.values()] });
      throw new Error('Unexpected public repository request.');
    },
    async connect(did, audience) {
      assert.equal(audience, pds);
      if (!await this.hasGrant(did)) throw new Error('Connect Bluesky block automation first.');
      return {
        async fetchHandler(path, init) {
          const body = JSON.parse(init.body);
          assert.equal(body.repo, did);
          const repo = repositories.get(did);
          const uri = 'at://' + did + '/' + collection + '/' + body.rkey;
          assert.equal(body.swapCommit, repo.head);
          repo.head = 'commit-' + ++next;
          if (path.endsWith('.createRecord')) {
            const record = { uri, cid: 'record-' + next, value: body.record };
            repo.records.set(uri, record);
            return Response.json({ uri, cid: record.cid, commit: { cid: repo.head } });
          }
          if (path.endsWith('.deleteRecord')) {
            assert.equal(repo.records.get(uri).cid, body.swapRecord);
            repo.records.delete(uri);
            return Response.json({ commit: { cid: repo.head } });
          }
          throw new Error('Unexpected authenticated repository request.');
        },
      };
    },
  };
}

function client(port) {
  const cookies = new Map();
  return {
    cookies,
    async send(path, { body, expected = 200, site = origin, host = 'automod.example' } = {}) {
      const raw = body === undefined ? undefined : JSON.stringify(body);
      const headers = { Host: host, Cookie: [...cookies].map(([key, value]) => key + '=' + value).join('; ') };
      if (raw !== undefined) Object.assign(headers, {
        Origin: site, 'X-Automod-Request': '1', 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(raw),
      });
      return new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, headers, method: raw === undefined ? 'GET' : 'POST' }, async res => {
          try {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            const text = Buffer.concat(chunks).toString('utf8');
            assert.equal(res.statusCode, expected, text);
            for (const header of res.headers['set-cookie'] ?? []) {
              assert.match(header, /; Secure; HttpOnly; SameSite=Lax$/);
              const [name, value] = header.split(';')[0].split('=');
              if (value) cookies.set(name, value);
              else cookies.delete(name);
            }
            resolve({ headers: res.headers, text, data: res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : null });
          } catch (error) {
            reject(error);
          }
        });
        req.on('error', reject);
        req.end(raw);
      });
    },
  };
}

async function begin(browser, mode, did) {
  const path = mode === 'login' ? '/auth/login' : '/auth/grant';
  const reply = await browser.send(path, { body: mode === 'login' ? { account: did } : {} });
  return '/oauth/callback?state=' + new URL(reply.data.url).searchParams.get('state');
}

async function signIn(browser, did) {
  const callback = await begin(browser, 'login', did);
  assert.equal((await browser.send(callback, { expected: 303 })).headers.location, '/');
  return callback;
}

test('block authorization accepts only the renewable create-and-delete grant for this DID', () => {
  assert.equal(hasBlockGrant(credential(alice, blockScope), alice), true);
  assert.equal(hasBlockGrant(credential(alice, blockScope), bob), false);
  assert.equal(hasBlockGrant(credential(alice, blockScope + ' transition:generic'), alice), false);
  assert.equal(hasBlockGrant(credential(alice, 'atproto repo:' + collection), alice), false);
  assert.equal(hasBlockGrant(credential(alice, 'atproto repo:' + collection + '?action=create'), alice), false);
  assert.equal(hasBlockGrant({ tokenSet: { sub: alice, scope: blockScope } }, alice), false);
});

test('hosted accounts have isolated rules, browser sessions, jobs, and OAuth grants', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'automod-hosted-test-'));
  const store = openStore(directory);
  const oauth = mockOAuth(store);
  const app = createHostedApp({ origin, directory, store, oauth, findAccount: async did => did });
  const server = createServer(app.web);
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const a = client(port);
  const b = client(port);
  const anonymous = client(port);
  assert.match((await anonymous.send('/')).text, /Sign in with Bluesky/);
  await anonymous.send('/api/history', { expected: 401 });
  await anonymous.send('/auth/login', { body: { account: outsider }, expected: 403 });
  await anonymous.send('/oauth/client.json', { host: 'bad.example', expected: 403 });
  assert.equal((await anonymous.send('/oauth/client.json')).data.client_id, origin + '/oauth/client.json');

  await app.admin({ did: alice, args: ['invite'] });
  await app.admin({ did: bob, args: ['invite'] });
  const aliceCallback = await begin(a, 'login', alice);
  assert.equal((await anonymous.send(aliceCallback, { expected: 303 })).headers.location, '/?auth=failed');
  assert.equal((await a.send(aliceCallback, { expected: 303 })).headers.location, '/');
  assert.equal((await a.send(aliceCallback, { expected: 303 })).headers.location, '/?auth=failed');
  const wrongBob = await begin(b, 'login', bob);
  assert.equal((await b.send(wrongBob + '&subject=' + alice, { expected: 303 })).headers.location, '/?auth=failed');
  await signIn(b, bob);
  assert.deepEqual((await a.send('/api/session')).data, { hosted: true, authorized: false });
  assert.deepEqual((await b.send('/api/session')).data, { hosted: true, authorized: false });

  const aliceRules = (await a.send('/api/rules')).data;
  const draft = { ...aliceRules, rules: [{ name: 'Private Alice rule', subjects: [target] }] };
  await a.send('/api/rules/save', { body: draft, site: 'https://other.example', expected: 403 });
  await a.send('/api/rules/save', { body: draft });
  assert.deepEqual((await b.send('/api/rules?owner=' + alice)).data.rules, []);
  assert.equal((await b.send('/api/history?did=' + alice)).data.account, bob);
  assert.equal((await app.admin({ did: alice, args: ['rules', 'show'] }))[0].rules[0].name, 'Private Alice rule');
  await assert.rejects(app.admin({ did: alice, args: ['--config', '/tmp/other.json', 'history'] }), /Unsupported/);
  await a.send('/api/apply', { body: {}, expected: 422 });
  assert.equal(oauth.repositories.get(alice).records.size, 0);

  const grant = await begin(a, 'grant', alice);
  assert.equal((await b.send(grant, { expected: 303 })).headers.location, '/?auth=failed');
  assert.equal((await a.send(grant, { expected: 303 })).headers.location, '/?auth=connected');
  assert.equal((await b.send('/api/session')).data.authorized, false);
  assert.equal((await a.send('/api/session')).data.authorized, true);
  await a.send('/auth/logout', { body: {} });
  await a.send('/api/history', { expected: 401 });
  await app.tick();
  assert.equal(oauth.repositories.get(alice).records.size, 1);
  assert.equal(oauth.repositories.get(bob).records.size, 0);
  await signIn(a, alice);
  assert.equal((await a.send('/api/session')).data.authorized, true);
  const aliceHistory = (await a.send('/api/history')).data;
  assert.equal(aliceHistory.events[0].rules[0], 'Private Alice rule');
  assert.equal(JSON.stringify(aliceHistory).includes('private-test-refresh-token'), false);
  assert.deepEqual((await b.send('/api/history')).data.events, []);
  await a.send('/auth/disconnect', { body: {} });
  assert.equal((await a.send('/api/session')).data.authorized, false);
  assert.equal(oauth.repositories.get(alice).records.size, 1);
  await app.admin({ did: bob, args: ['uninvite'] });
  await b.send('/api/history', { expected: 401 });
});
