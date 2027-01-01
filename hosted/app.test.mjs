import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { runCommand } from '../commands.mjs';
import { migrateHostedAccounts } from '../migration.mjs';
import { openDatabase } from '../state.mjs';
import { revisionOf } from '../policy.mjs';
import { createHostedApp } from './app.mjs';
import { blockScope, hasBlockGrant, hasMuteGrant, moderationScope, createOAuth } from './oauth.mjs';
import { openStore } from './store.mjs';
import { origin, pds, alice, bob, outsider, target, collection, credential, mockOAuth } from '../testing/mock-oauth.mjs';

function client(port) {
  const cookies = new Map();
  return {
    cookies,
    async events(suffix = '') {
      const headers = { Host: 'automod.example', Cookie: [...cookies].map(pair => pair.join('=')).join('; ') };
      const req = request({ host: '127.0.0.1', port, path: '/api/events' + suffix, headers });
      req.end();
      const [res] = await once(req, 'response');
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'], /^text\/event-stream/);
      assert.match(res.headers['cache-control'], /no-store/);
      const lines = createInterface({ input: res })[Symbol.asyncIterator]();
      return {
        close: () => res.destroy(),
        async next() {
          for (;;) {
            const { done, value } = await lines.next();
            if (done) return;
            if (value.startsWith('data: ')) return JSON.parse(value.slice(6));
          }
        },
      };
    },
    async send(path, {
      body, expected = 200, site = origin, host = 'automod.example', writeHeader = true, authorization,
    } = {}) {
      const raw = body === undefined ? undefined : JSON.stringify(body);
      const headers = { Host: host, Cookie: [...cookies].map(([key, value]) => key + '=' + value).join('; ') };
      if (authorization) headers.Authorization = authorization;
      if (raw !== undefined) Object.assign(headers, {
        ...(site ? { Origin: site } : {}), ...(writeHeader ? { 'X-Automod-Request': '1' } : {}),
        'Content-Type': 'application/json',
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
  const reply = await browser.send(path, { body: mode === 'login' ? { account: did } : mode === 'moderate' ? { mutes: true } : {} });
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

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'automod-hosted-test-'));
  const store = openStore(directory);
  const oauth = mockOAuth(store);
  options.configureOAuth?.(oauth);
  const app = createHostedApp({ origin, store, oauth, findAccount: async did => did, run: options.run });
  const server = createServer(app.web);
  t.after(async () => {
    app.closeEvents();
    await new Promise(resolve => server.close(resolve));
    await app.drain();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { app, oauth, store, directory, newBrowser: () => client(server.address().port) };
}

test('hosted migration imports legacy accounts beside existing grants, tokens, and invites', async t => {
  const { app, oauth, directory, store, newBrowser } = await fixture(t);
  const folder = did => join(directory, 'accounts', createHash('sha256').update(did).digest('hex'));
  const base = did => JSON.stringify({ accountDid: did, pds, allow: [], rules: [] }, null, 2) + '\n';
  const runId = '20d7f102-c9f1-41c7-ad6d-e40889d32484';
  const activePolicy = { allow: [], rules: [{ name: 'Private migrated rule', subjects: [target] }] };
  const receipt = { runId, received: 1, created: 1, alreadyBlocked: 0, held: 0, excluded: 0 };
  const previewId = '80a92f2c-8a3a-4363-b83e-4e280918500c';
  const event = { action: 'blocked', did: target, at: '2026-12-27T00:00:00.000Z',
    cid: 'owned', provenance: { run: runId, kind: 'submit' } };
  const ledger = {
    version: 1, account: alice, paused: true, activePolicy, lastRun: { id: runId, status: 'complete' },
    entries: { [target]: { kind: 'held', reason: 'Existing hold' } }, history: [event],
    previews: { [previewId]: { id: previewId, plan: [] } },
    submissions: { [revisionOf('original')]: { digest: revisionOf(JSON.stringify([target])), runId, receipt } },
  };
  await app.admin({ did: alice, args: ['invite'] });
  await oauth.acceptGrant(alice, credential(alice, blockScope));
  const token = store.rotateSubmissionToken(alice);
  await mkdir(folder(alice), { recursive: true, mode: 0o700 });
  await writeFile(join(folder(alice), 'rules.json'), base(alice));
  await writeFile(join(folder(alice), alice + '.json'), JSON.stringify(ledger));
  await mkdir(folder(bob), { recursive: true, mode: 0o700 });
  await writeFile(join(folder(bob), 'rules.json'), base(bob));

  await migrateHostedAccounts(store.accounts, directory);
  await migrateHostedAccounts(store.accounts, directory);
  assert.deepEqual(store.accounts.initialized().sort(), [alice, bob]);
  assert.equal(store.accounts.config(alice), base(alice));
  const [history] = await app.admin({ did: alice, args: ['history'] });
  assert.equal(history.paused, true);
  assert.deepEqual(history.events, [event]);
  assert.equal(history.entries[0].reason, 'Existing hold');
  assert.deepEqual(store.accounts.load(alice, { includePreviews: true }).state.previews, ledger.previews);
  assert.deepEqual((await app.admin({ did: alice, args: ['rules', 'show'] }))[0].rules, activePolicy.rules);
  assert.equal((await app.admin({ did: alice, args: ['connection'] }))[0].authorized, true);
  await assert.rejects(app.admin({ did: bob, args: ['history'] }), /not invited/);
  const replay = await newBrowser().send('/api/submissions', { authorization: 'Bearer ' + token,
    body: { dids: [target], requestId: 'original' }, site: null, writeHeader: false });
  assert.deepEqual(replay.data, receipt);
  assert.equal(oauth.repositories.get(alice).records.size, 0);
});

test('hosted accounts have isolated rules, browser sessions, jobs, and OAuth grants', async t => {
  const { app, oauth, newBrowser } = await fixture(t);
  const a = newBrowser();
  const b = newBrowser();
  const anonymous = newBrowser();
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
  assert.deepEqual((await a.send('/api/session')).data, { hosted: true, account: alice, authorized: false });
  assert.deepEqual((await b.send('/api/session')).data, { hosted: true, account: bob, authorized: false });

  const aliceRules = (await a.send('/api/rules')).data;
  const edited = { ...aliceRules, rules: [{ name: 'Private Alice rule', subjects: [target] }] };
  const { data: preview } = await a.send('/api/rules/preview', { body: edited });
  await b.send('/api/rules/once', { body: { id: preview.previewId }, expected: 409 });
  await a.send('/api/apply', { body: {} });
  assert.equal(oauth.repositories.get(alice).records.size, 0);
  await a.send('/api/rules/activate', { body: edited, site: 'https://other.example', expected: 403 });
  await a.send('/api/rules/activate', { body: edited, writeHeader: false, expected: 403 });
  await a.send('/api/rules/activate', { body: edited });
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
  const page = (await a.send('/api/history/page', { body: {} })).data;
  assert.deepEqual(page.events, aliceHistory.events);
  assert.deepEqual((await app.admin({ did: alice, args: ['history', 'page'] }))[0], page);
  await assert.rejects(app.admin({ did: alice, args: ['history', 'page', '--config=oops'] }), /Unsupported/);
  const other = (await b.send('/api/history/page', { body: { account: page.events[0].did } })).data;
  assert.deepEqual(other.events, []);
  assert.deepEqual(other.entries, []);
  assert.deepEqual(other.undoableRuns, []);
  assert.equal(other.changes.total, 0);
  assert.equal(JSON.stringify(aliceHistory).includes('private-test-refresh-token'), false);
  assert.deepEqual((await b.send('/api/history')).data.events, []);
  await a.send('/auth/disconnect', { body: {} });
  assert.equal((await a.send('/api/session')).data.authorized, false);
  assert.equal(oauth.repositories.get(alice).records.size, 1);
  await app.admin({ did: bob, args: ['uninvite'] });
  await b.send('/api/history', { expected: 401 });
});

test('interrupted previews stay private across sign-in, discard and operator retries', async t => {
  const { app, oauth, newBrowser } = await fixture(t);
  const a = newBrowser();
  const b = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await app.admin({ did: bob, args: ['invite'] });
  await signIn(a, alice);
  await signIn(b, bob);
  const body = { allow: [], rules: [{ name: 'Private match', subjects: [target] }] };
  const preview = async () => (await a.send('/api/rules/preview', { body })).data.previewId;
  const id = await preview();
  await a.send('/api/rules/once', { body: { id }, expected: 422 });
  const [batch] = (await a.send('/api/history')).data.interruptedBatches;
  assert.equal(batch.previewId, id);
  assert.equal(batch.remaining[0].did, target);
  const summary = (await a.send('/api/history/page', { body: {} })).data.interruptedBatches[0];
  assert.equal(summary.candidates.total, 1);
  assert.equal(summary.remaining, undefined);
  const query = { body: { batch: id, candidates: 1 } };
  assert.deepEqual((await a.send('/api/history/page', query)).data.interruptedBatches[0].remaining, batch.remaining);
  assert.deepEqual((await b.send('/api/history/page', query)).data.interruptedBatches, []);
  assert.deepEqual((await b.send('/api/history')).data.interruptedBatches, []);
  await b.send('/api/rules/discard', { body: { id }, expected: 422 });
  const separate = await preview();
  assert.notEqual(id, separate);
  await a.send('/api/rules/once', { body: { id: separate }, expected: 422 });
  await a.send('/api/rules/discard', { body: { id: separate } });
  await a.send('/api/rules/once', { body: { id: separate }, expected: 409 });
  assert.deepEqual((await a.send('/api/history')).data.interruptedBatches, [batch]);
  const grant = await begin(a, 'grant', alice);
  await a.send(grant, { expected: 303 });
  await app.admin({ did: alice, args: ['rules', 'once', id] });
  assert.equal(oauth.repositories.get(alice).records.size, 1);
  const { data } = await a.send('/api/history');
  assert.equal(data.events[0].provenance.run, batch.runId);
  assert.deepEqual(data.interruptedBatches, []);
});

test('muting is opt-in, DID bound and limited to the required AppView methods', async t => {
  const { app, oauth, newBrowser, store } = await fixture(t);
  const sdk = await createOAuth(origin, store);
  t.after(() => sdk.close());
  assert.equal(sdk.metadata.scope, moderationScope);
  assert.equal(hasMuteGrant(credential(alice, blockScope), alice), false);
  assert.equal(hasMuteGrant(credential(alice, moderationScope), alice), true);
  assert.equal(hasMuteGrant(credential(alice, moderationScope), bob), false);
  for (const scope of [moderationScope.replace('api.bsky.app', 'example.com'),
    moderationScope.replace('getProfiles', 'getProfile'), moderationScope.split(' ').slice(0, -1).join(' '),
    moderationScope + ' transition:generic']) assert.equal(hasBlockGrant(credential(alice, scope), alice), false);
  const a = newBrowser(), b = newBrowser(), daemon = newBrowser();
  for (const [browser, did] of [[a, alice], [b, bob]]) {
    await app.admin({ did, args: ['invite'] });
    await signIn(browser, did);
    await browser.send(await begin(browser, 'grant', did), { expected: 303 });
  }
  const { data: { token } } = await a.send('/api/submission-token', { body: { action: 'rotate' } });
  const submit = (action, expected = 200) => daemon.send('/api/submissions', {
    authorization: 'Bearer ' + token, body: { action, dids: [target] }, expected, site: null, writeHeader: false,
  });
  await submit('mute', 422);
  assert.equal(oauth.repositories.get(alice).records.size, 0);
  await a.send(await begin(a, 'moderate', alice), { expected: 303 });
  assert.equal((await a.send('/api/session')).data.muteAuthorized, true);
  assert.equal((await b.send('/api/session')).data.muteAuthorized, undefined);
  for (const [action, mask] of [['mute-quotes', 2], ['mute-reposts', 3], ['mute', 7]]) {
    assert.equal((await submit(action)).data.muted, 1);
    assert.equal(oauth.repositories.get(alice).mutes.get(target), mask);
  }
  assert.equal((await b.send('/api/history')).data.entries.length, 0);
  await a.send('/api/release-mute', { body: { did: target } });
  assert.equal(oauth.repositories.get(alice).mutes.size, 0);
  assert.equal(oauth.repositories.get(alice).records.size, 0);
});

test('submission tokens authorize add-only batches for their one account', async t => {
  const { app, oauth, newBrowser } = await fixture(t);
  const a = newBrowser();
  const b = newBrowser();
  const daemon = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await app.admin({ did: bob, args: ['invite'] });
  await signIn(a, alice);
  await signIn(b, bob);
  assert.deepEqual((await b.send('/api/submission-token')).data, { configured: false });
  await a.send('/api/submission-token', { body: { action: 'rotate' }, site: 'https://other.example', expected: 403 });
  const { data: { token } } = await a.send('/api/submission-token', { body: { action: 'rotate' } });
  assert.deepEqual((await a.send('/api/submission-token')).data, { configured: true });

  const body = { dids: [target, alice, target], requestId: 'batch-1' };
  const submit = (body, expected = 200, value = token) => daemon.send('/api/submissions', {
    authorization: 'Bearer ' + value, body, expected, site: null, writeHeader: false,
  });
  await a.send('/api/submissions', { body, expected: 401 });
  await submit(body, 403);
  const grant = await begin(a, 'grant', alice);
  await a.send(grant, { expected: 303 });
  await daemon.send('/api/history', { authorization: 'Bearer ' + token, expected: 401 });
  await daemon.send('/api/submission-token', { authorization: 'Bearer ' + token, expected: 401 });
  await daemon.send('/api/submission-token', { authorization: 'Bearer ' + token,
    body: { action: 'rotate' }, expected: 401 });
  await submit({ ...body, account: bob }, 400);
  await submit({ dids: ['@target.example'] }, 400);
  await a.send('/api/pause', { body: {} });
  await submit(body, 409);
  await a.send('/api/unpause', { body: {} });

  const { data: receipt } = await submit(body);
  assert.deepEqual(receipt, {
    runId: receipt.runId, received: 2, created: 1, alreadyBlocked: 0, held: 0, excluded: 1,
  });
  assert.deepEqual((await submit({ ...body, dids: [alice, target] })).data, receipt);
  await submit({ ...body, dids: [outsider] }, 409);
  assert.equal(oauth.repositories.get(bob).records.size, 0);
  assert.deepEqual((await a.send('/api/rules/active')).data.rules, []);
  await app.admin({ did: alice, args: ['apply', '--prune'] });
  assert.equal(oauth.repositories.get(alice).records.size, 1);
  const history = (await a.send('/api/history')).data;
  assert.equal(history.events[0].provenance.kind, 'submit');
  assert.equal(history.events[0].provenance.run, receipt.runId);
  assert.ok(!JSON.stringify(history).includes(token));
  await a.send('/api/undo', { body: { id: receipt.runId } });
  assert.equal(oauth.repositories.get(alice).records.size, 0);
  assert.equal((await submit({ dids: [target] })).data.held, 1);
  await a.send('/api/resume', { body: { did: target } });
  assert.deepEqual((await submit(body)).data, receipt);
  assert.equal(oauth.repositories.get(alice).records.size, 0);

  const [rotated] = await app.admin({ did: alice, args: ['submission-token', 'rotate'] });
  await submit(body, 401);
  assert.equal((await submit({ dids: [target] }, 200, rotated.token)).data.created, 1);
  await a.send('/api/submission-token', { body: { action: 'revoke' } });
  await submit(body, 401, rotated.token);
  const [next] = await app.admin({ did: alice, args: ['submission-token', 'rotate'] });
  await app.admin({ did: alice, args: ['uninvite'] });
  await app.admin({ did: alice, args: ['invite'] });
  await submit(body, 401, next.token);
});

test('automation consent is bound to the exact browser session for the same DID', async t => {
  const { app, newBrowser } = await fixture(t);
  const a = newBrowser();
  const another = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await signIn(a, alice);
  await signIn(another, alice);

  const callback = await begin(a, 'grant', alice);
  another.cookies.set('__Host-automod-flow', a.cookies.get('__Host-automod-flow'));
  assert.equal((await another.send(callback, { expected: 303 })).headers.location, '/?auth=failed');
  assert.equal((await a.send('/api/session')).data.authorized, false);
  assert.equal((await a.send(callback, { expected: 303 })).headers.location, '/?auth=failed');
  assert.equal((await a.send(await begin(a, 'grant', alice), { expected: 303 })).headers.location, '/?auth=connected');
  assert.equal((await another.send('/api/session')).data.authorized, true);
});

test('a writer excludes competing writes but allows reads for its account and other accounts', { timeout: 10_000 }, async t => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { app, newBrowser } = await fixture(t, { async run(args, options) {
    if (args[0] === 'apply' && options.expectedAccount === alice) {
      entered.resolve();
      await finish.promise;
    }
    return runCommand(args, options);
  } });
  const a = newBrowser();
  const b = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await app.admin({ did: bob, args: ['invite'] });
  await signIn(a, alice);
  await signIn(b, bob);
  await a.send(await begin(a, 'grant', alice), { expected: 303 });
  await b.send(await begin(b, 'grant', bob), { expected: 303 });
  const outstanding = a.send('/api/apply', { body: {} });
  try {
    await Promise.race([entered.promise, outstanding.then(() => assert.fail('The held command returned early.'))]);
    await a.send('/api/history');
    await a.send('/api/plan', { body: {} });
    await a.send('/api/rules/preview', { body: { rules: [] }, expected: 409 });
    await a.send('/api/apply/start', { body: {}, expected: 409 });
    await assert.rejects(app.admin({ did: alice, args: ['pause'] }), /Another command/);
    assert.equal((await b.send('/api/history')).data.account, bob);
    await app.tick();
    assert.equal((await b.send('/api/history')).data.lastRun.kind, 'tick');
    assert.deepEqual(await app.admin({ did: bob, args: ['pause'] }), [{ paused: true }]);
  } finally {
    finish.resolve();
    await outstanding;
  }
  assert.equal((await a.send('/api/history')).data.paused, false);
  assert.equal((await a.send('/api/history')).data.lastRun.status, 'complete');
  assert.equal((await b.send('/api/history')).data.paused, true);
});

test('removing an invitation withdraws local authority before a failing remote revocation', { timeout: 10_000 }, async t => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { app, directory, newBrowser } = await fixture(t, {
    configureOAuth(oauth) {
      oauth.revokeGrant = async (did, credential) => {
        entered.resolve({ did, credential });
        await finish.promise;
        throw new Error('test provider is unavailable');
      };
    },
  });
  const browser = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await signIn(browser, alice);
  await browser.send(await begin(browser, 'grant', alice), { expected: 303 });
  const withdrawal = app.admin({ did: alice, args: ['uninvite'] });
  try {
    const detached = await Promise.race([entered.promise, withdrawal.then(() => assert.fail('Revocation returned early.'))]);
    assert.equal(detached.did, alice);
    assert.equal(detached.credential.tokenSet.sub, alice);
    const reopened = openStore(directory);
    try {
      assert.equal(reopened.admitted(alice), false);
      assert.equal(await reopened.values('grants').get(alice), undefined);
      await app.admin({ did: alice, args: ['invite'] });
      assert.deepEqual(reopened.enabled(), []);
      await browser.send('/api/history', { expected: 401 });
    } finally {
      reopened.close();
    }
  } finally {
    finish.resolve();
  }
  assert.deepEqual(await withdrawal, [{ uninvited: alice, authorized: false, revocationConfirmed: false }]);
  await signIn(browser, alice);
  assert.equal((await browser.send('/api/session')).data.authorized, false);
});

test('list tokens, membership, overlapping releases and request IDs are isolated by list and owner', async t => {
  const { app, oauth, newBrowser } = await fixture(t);
  const a = newBrowser();
  const b = newBrowser();
  const daemon = newBrowser();
  const first = 'Example List';
  const second = 'Quiet Lake';
  const manual = 'did:plc:manual';
  const single = 'did:plc:single';
  const another = 'did:plc:another';
  const policy = { lists: [{ name: first, subjects: [manual] }, { name: second }],
    rules: [{ name: 'Private match', subjects: [target], list: first }], allow: [outsider] };
  for (const [browser, did] of [[a, alice], [b, bob]]) {
    await app.admin({ did, args: ['invite'] });
    await signIn(browser, did);
    await browser.send(await begin(browser, 'grant', did), { expected: 303 });
    await browser.send('/api/rules/activate', { body: policy });
  }
  const repo = oauth.repositories.get(alice);
  const uri = 'at://' + alice + '/' + collection + '/3jzfcijpj2z2a';
  repo.records.set(uri, { uri, cid: 'manual', value: { $type: collection, subject: manual, createdAt: '2026-01-01' } });
  await a.send('/api/apply', { body: {} });
  const targets = () => [...repo.records.values()].map(item => item.value.subject).sort();
  assert.deepEqual(targets(), [manual, target]);
  const rotate = async list => (await a.send('/api/submission-token', { body: { list, action: 'rotate' } })).data.token;
  const one = await rotate(first);
  const two = (await app.admin({ did: alice, args: ['submission-token', 'rotate', second] }))[0].token;
  assert.equal((await b.send('/api/submission-token?list=' + encodeURIComponent(first))).data.configured, false);
  assert.equal((await a.send('/api/submission-token')).data.configured, false);
  const send = async (token, dids, expected = 200, extra) => (await daemon.send('/api/submissions', {
    authorization: 'Bearer ' + token, expected, body: { requestId: 'batch', dids, ...extra },
  })).data;
  await send(one, [target], 400, { list: second });
  const receipt = await send(one, [single, outsider, alice]);
  assert.equal(receipt.excluded, 2);
  assert.equal(receipt.created, 1);
  assert.equal((await send(two, [target])).alreadyBlocked, 1);
  await send(one, [target], 409);
  assert.deepEqual(targets(), [manual, single, target]);
  const inspect = async name => (await a.send('/api/lists/inspect', { body: { name } })).data;
  const report = await inspect(first);
  assert.equal(report.releasable, 1);
  const shared = report.members.find(row => row.did === target);
  assert.equal(shared.shared, true);
  assert.deepEqual(new Set(shared.lists), new Set([first, second]));
  const why = (await a.send('/api/lists/why?did=' + target)).data;
  assert.deepEqual(new Set(why.lists.map(list => list.name)), new Set([first, second]));
  assert.equal(why.original.evidence[0].list, first);
  const { data: undo } = await a.send('/api/undo', { body: { id: why.original.run } });
  assert.equal(undo[0].action, 'skipped');
  assert.ok(targets().includes(target));
  assert.equal(report.members.find(row => row.did === manual).release, false);
  assert.equal(report.members.find(row => row.did === single).evidence[0].run, receipt.runId);
  assert.equal((await b.send('/api/lists/inspect', { body: { name: second } })).data.members.length, 0);
  assert.ok([...repo.records.values()].every(item => !JSON.stringify(item).includes(first)));
  await app.admin({ did: alice, args: ['submit', '-', first], draft: { dids: [another] } });
  await a.send('/api/lists/remove', {
    body: { name: first, did: single, membershipRevision: report.membershipRevision }, expected: 422,
  });
  assert.ok((await inspect(first)).members.some(member => member.did === single));
  await a.send('/api/lists/release', { body: { name: first, revision: report.revision }, expected: 422 });
  assert.equal(targets().length, 4);
  await a.send('/api/lists/release', { body: { name: first, revision: (await inspect(first)).revision } });
  assert.deepEqual(targets(), [manual, target]);
  await a.send('/api/rules/activate', { body: { ...policy, rules: [] } });
  await app.admin({ did: alice, args: ['apply', '--prune'] });
  assert.deepEqual(targets(), [manual, target], 'the other list still requires the rule-created record');
  await a.send('/api/lists/remove', { body: { name: second, did: target,
    membershipRevision: (await inspect(second)).membershipRevision } });
  assert.equal((await inspect(second)).members.length, 0);
  await app.admin({ did: alice, args: ['apply', '--prune'] });
  assert.deepEqual(targets(), [manual]);
  await a.send('/api/rules/activate', { body: { lists: [{ name: second, enabled: false }], rules: [] } });
  await send(one, [single, outsider, alice], 401);
  await send(two, [single], 409, { requestId: 'next' });
  await a.send('/api/rules/activate', { body: policy });
  await send(one, [single], 401);
  const replacement = await rotate(first);
  assert.equal((await send(replacement, [single])).held, 1);
  assert.equal((await inspect(first)).members.some(row => row.did === another), false);
  await app.admin({ did: alice, args: ['uninvite'] });
  await app.admin({ did: alice, args: ['invite'] });
  await send(replacement, [single], 401);
  await send(two, [target], 401);
});

test('hosted worker retries only approved due jobs after browser logout, pause and lost responses', async t => {
  const { app, oauth, store, newBrowser } = await fixture(t);
  const a = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await signIn(a, alice);
  const preview = async subjects => (await a.send('/api/rules/preview', {
    body: { rules: [{ name: 'Review', subjects }] },
  })).data.previewId;
  await preview([bob]);
  const subjects = Array.from({ length: 201 }, (_, i) => 'did:plc:s' + i);
  const id = await preview(subjects);
  const [job] = (await a.send('/api/rules/queue', { body: { id } })).data;
  const repo = oauth.repositories.get(alice);
  await app.recover();
  assert.equal(repo.records.size, 0);
  await a.send(await begin(a, 'grant', alice), { expected: 303 });
  await a.send('/api/pause', { body: {} });
  await app.recover();
  assert.equal(repo.records.size, 0);
  await a.send('/api/unpause', { body: {} });
  await a.send('/auth/logout', { body: {} });
  const connect = oauth.connect.bind(oauth);
  oauth.connect = async (...args) => {
    const client = await connect(...args);
    return { async fetchHandler(...args) {
      await client.fetchHandler(...args);
      throw new Error('Dropped after applying');
    } };
  };
  await app.recover();
  assert.equal(repo.records.size, 200);
  const history = async () => (await app.admin({ did: alice, args: ['history'] }))[0];
  const [retry] = (await history()).interruptedBatches;
  assert.equal(retry.failures, 1);
  assert.ok(Date.parse(retry.retryAt) > Date.now());
  oauth.connect = connect;
  await app.recover();
  assert.equal(repo.records.size, 200);
  const { state, save } = store.accounts.load(alice, { includePreviews: true });
  state.previews[id].retryAt = new Date(0).toISOString();
  save();
  await app.recover();
  const after = await history();
  assert.deepEqual(after.interruptedBatches, []);
  assert.equal(after.events.length, 201);
  assert.ok(after.events.every(event => event.provenance.run === job.runId));
  assert.deepEqual(new Set([...repo.records.values()].map(row => row.value.subject)), new Set(subjects));
  await signIn(a, alice);
  const next = await preview([bob]);
  const [queued] = (await a.send('/api/rules/queue', { body: { id: next } })).data;
  await a.send('/api/undo', { body: { id: queued.runId } });
  await app.recover();
  assert.equal(repo.records.size, 201);
  assert.deepEqual((await history()).interruptedBatches, []);
});

test('pause waits for a write in flight, then stops the worker before the next write', async t => {
  const { app, oauth, newBrowser } = await fixture(t);
  const a = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await signIn(a, alice);
  await a.send(await begin(a, 'grant', alice), { expected: 303 });
  const { data: { previewId } } = await a.send('/api/rules/preview', {
    body: { rules: [{ name: 'Batch', subjects: Array.from({ length: 201 }, (_, i) => 'did:plc:s' + i) }] },
  });
  await a.send('/api/rules/queue', { body: { id: previewId } });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const connect = oauth.connect.bind(oauth);
  oauth.connect = async (...args) => {
    const client = await connect(...args);
    return { async fetchHandler(...args) {
      started.resolve();
      await finish.promise;
      return client.fetchHandler(...args);
    } };
  };
  const working = app.recover();
  let pausing;
  try {
    await started.promise;
    assert.equal((await a.send('/api/history')).data.lastRun.status, 'running');
    const [pairing] = await app.admin({ did: alice, args: ['extension', 'pair', 'read', 'Busy browser'] });
    const { data: { token } } = await a.send('/api/extension/redeem', { body: { code: pairing.code } });
    const { data: status } = await a.send('/api/extension/command', {
      authorization: 'Bearer ' + token, body: { action: 'status' },
    });
    assert.equal(status.pending, 1);
    assert.equal(status.lastRun.status, 'running');
    assert.equal(status.lastRun.progress.total, 201);
    assert.equal(status.lastRun.progress.created, 0);
    pausing = app.admin({ did: alice, args: ['pause'] });
  } finally {
    finish.resolve();
    await Promise.all([working, pausing]);
  }
  await app.recover();
  assert.equal(oauth.repositories.get(alice).records.size, 200);
  const paused = (await a.send('/api/history')).data;
  assert.equal(paused.interruptedBatches[0].remaining.length, 1);
  assert.equal(paused.lastRun.status, 'stopped');
  assert.equal(paused.lastRun.error, undefined);
  assert.equal(paused.lastRun.progress.created, 200);
  await a.send('/api/unpause', { body: {} });
  await app.recover();
  assert.equal(oauth.repositories.get(alice).records.size, 201);
});

test('bulk migration freezes the preview, preserves private names and queues each eligible DID once', async t => {
  const { app, oauth, newBrowser, store } = await fixture(t);
  const a = newBrowser();
  const b = newBrowser();
  for (const [did, browser] of [[alice, a], [bob, b]]) {
    await app.admin({ did, args: ['invite'] });
    await signIn(browser, did);
  }
  await a.send(await begin(a, 'grant', alice), { expected: 303 });
  const held = 'did:plc:held';
  const manual = 'did:plc:manual';
  const late = 'did:plc:late';
  const { state, save } = store.accounts.load(alice);
  state.entries[held] = { kind: 'held', reason: 'User override' };
  save();
  const repo = oauth.repositories.get(alice);
  const manualUri = 'at://' + alice + '/' + collection + '/manual';
  repo.records.set(manualUri, { uri: manualUri, cid: 'manual', value: {
    $type: collection, subject: manual, createdAt: '2026-01-01',
  } });
  const base = 'at://' + alice + '/app.bsky.graph.list';
  const sources = ['one', 'two', 'feed'].map((key, index) => ({
    uri: base + '/' + key, value: { $type: 'app.bsky.graph.list', name: 'Willow',
      purpose: 'app.bsky.graph.defs#' + (index === 2 ? 'curatelist' : 'modlist') },
  }));
  let members = [[0, target], [1, target], [0, manual], [0, held], [1, outsider], [1, alice], [2, late]];
  let scans = 0;
  const original = oauth.safeFetch;
  oauth.safeFetch = async url => {
    const type = url.searchParams.get('collection');
    if (!type || type === collection) return original(url);
    assert.equal(url.searchParams.get('repo'), alice);
    if (type === 'app.bsky.graph.list') return Response.json({ records: sources });
    assert.equal(type, 'app.bsky.graph.listitem');
    const page = url.searchParams.has('cursor');
    if (!page) scans++;
    const rows = members.map(([index, subject], i) => ({ uri: base + 'item/' + i, value: {
      $type: type, list: sources[index].uri, subject,
    } }));
    return Response.json(page ? { records: rows.slice(2) } : { records: rows.slice(0, 2), cursor: 'next' });
  };
  await a.send('/api/rules/activate', { body: { allow: [outsider], lists: [{ name: 'Willow' }], rules: [] } });
  assert.equal((await a.send('/api/imports/discover')).data.length, 2);
  assert.equal(scans, 0);
  const { data: report } = await a.send('/api/imports/preview', { body: { sources: ['all'] } });
  assert.equal(scans, 1);
  assert.equal(report.unique, 5);
  assert.equal(report.excluded, 2);
  assert.equal(report.held, 1);
  assert.equal(report.existing, 1);
  assert.equal(report.creates, 1);
  assert.equal(report.overlapping, 1);
  assert.deepEqual(report.lists.map(row => row.list), ['Willow (2)', 'Willow (3)']);
  const inspect = async filter => (await a.send('/api/imports/inspect', { body: { id: report.previewId, filter } })).data;
  assert.deepEqual(await inspect('all'), report.accounts);
  assert.deepEqual((await inspect('overlap')).members, [
    { did: target, action: 'create', lists: ['Willow (2)', 'Willow (3)'] },
  ]);
  assert.deepEqual((await inspect('create')).members, (await inspect(target)).members);
  assert.equal((await inspect('blocked')).members[0].did, manual);
  assert.equal((await inspect('held')).members[0].reason, 'User override');
  assert.deepEqual((await inspect('excluded')).members.map(row => row.reason).sort(), ['On the allowlist', 'Your account']);
  assert.equal((await inspect(late)).range.total, 0);
  await b.send('/api/imports/inspect', { body: { id: report.previewId }, expected: 422 });
  await a.send('/api/imports/inspect', { body: { id: report.previewId, page: -1 }, expected: 400 });
  await a.send('/api/imports/inspect', { body: { id: report.previewId, filter: '--help' }, expected: 400 });
  assert.deepEqual((await a.send('/api/imports')).data, []);
  const body = { id: report.previewId, enabled: true };
  await b.send('/api/imports/snapshot', { body, expected: 422 });
  await a.send('/api/imports/snapshot', { body, site: 'https://other.example', expected: 403 });
  members = [[1, late]];
  assert.equal((await inspect(target)).members[0].action, 'create');
  await a.send('/api/imports/snapshot', { body: { ...body, except: [late] }, expected: 422 });
  await a.send('/api/imports/snapshot', { body: { ...body, except: [42] }, expected: 400 });
  await a.send('/api/imports/snapshot', { body: { ...body, except: 'oops' }, expected: 400 });
  assert.deepEqual((await a.send('/api/imports')).data, []);
  const { data: imported } = await a.send('/api/imports/snapshot', { body });
  await a.send('/api/imports/inspect', { body: { id: report.previewId }, expected: 422 });
  assert.equal(imported.queued, 1);
  assert.equal(repo.records.size, 1);
  await a.send('/api/imports/snapshot', { body, expected: 422 });
  await app.recover();
  await app.tick();
  assert.equal(scans, 1, 'saved snapshots never read the original again');
  assert.equal(repo.records.size, 2);
  assert.ok(repo.records.has(manualUri));
  const history = (await a.send('/api/history')).data;
  const created = history.events.filter(event => event.action === 'blocked');
  assert.equal(created.length, 1);
  assert.equal(created[0].did, target);
  assert.equal(created[0].provenance.run, imported.runId);
  assert.deepEqual(created[0].provenance.evidence.map(item => item.uri), sources.slice(0, 2).map(row => row.uri));
  const [one, two] = (await a.send('/api/imports/verify', { body: {} })).data;
  const [device] = await app.admin({ did: alice, args: ['extension', 'pair', 'read', 'Coverage'] });
  const token = store.redeemExtension(device.code).token;
  const { data: coverage } = await a.send('/api/extension/command', {
    authorization: 'Bearer ' + token, body: { action: 'list', actor: alice, key: 'one' },
  });
  assert.equal(coverage.list, 'Willow (2)');
  assert.equal(coverage.held, 1);
  assert.equal(coverage.blocked, 2);
  assert.equal(one.blocked, 2);
  assert.equal(one.verified, false);
  assert.deepEqual(one.held, [held]);
  assert.equal(two.verified, true);
  assert.equal(two.excluded.length, 2);
  assert.ok(!JSON.stringify([...repo.records.values()]).includes('Willow'));
  assert.deepEqual((await b.send('/api/imports')).data, []);
  await a.send('/api/imports/remove', { body: { name: one.list, did: target } });
  assert.deepEqual((await a.send('/api/lists/why?did=' + target)).data.lists, [{ name: two.list, enabled: true }]);
  const [repeat] = await app.admin({ did: alice, args: ['imports', 'snapshot', 'all'] });
  assert.equal(repeat.skipped.length, 2);
  assert.equal(repeat.lists.length, 0);
  await a.send('/api/rules/activate', { body: { lists: [], rules: [] } });
  assert.deepEqual((await a.send('/api/imports')).data, []);
  assert.equal(repo.records.size, 2);
});

test('mirrors isolate remote changes, last good pages, local members, holds and disconnect', async t => {
  const { app, oauth, newBrowser } = await fixture(t);
  const a = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await signIn(a, alice);
  await a.send(await begin(a, 'grant', alice), { expected: 303 });
  const uri = 'at://' + bob + '/app.bsky.graph.list/abc';
  const url = 'https://bsky.app/profile/' + bob + '/lists/abc?ref=share';
  const name = 'Mirror list';
  const local = 'did:plc:local';
  const daemon = 'did:plc:daemon';
  const next = 'did:plc:next';
  const original = oauth.safeFetch;
  let members = [target, outsider];
  let fail = false;
  let reads = 0;
  oauth.safeFetch = async url => {
    if (url.origin !== 'https://public.api.bsky.app') return original(url);
    assert.equal(url.pathname, '/xrpc/app.bsky.graph.getList');
    assert.equal(url.searchParams.get('list'), uri);
    reads++;
    const second = url.searchParams.has('cursor');
    if (second && fail) return Response.json({ error: 'Unavailable' }, { status: 503 });
    const list = { name, uri, creator: { did: bob }, cid: 'stable', purpose: 'app.bsky.graph.defs#modlist',
      listItemCount: members.length };
    const items = members.map((did, i) => ({ subject: { did }, uri: 'at://' + bob + '/app.bsky.graph.listitem/' + i }));
    return Response.json(second ? { list, items: items.slice(1) } : { list, items: items.slice(0, 1), cursor: '2' });
  };
  const admin = async (...args) => (await app.admin({ did: alice, args }))[0];
  const repo = oauth.repositories.get(alice);
  const blocked = () => [...repo.records.values()].map(item => item.value.subject).sort();
  const result = await admin('imports', 'mirror', url, uri);
  assert.equal(result.queued, 2);
  assert.equal(reads, 2, 'canonical URIs deduplicate URL inputs');
  members = [next, outsider];
  await admin('imports', 'sync', name);
  await app.recover();
  assert.deepEqual(blocked(), [outsider], 'removed members are not queued and new members wait for tick');
  const policy = await admin('rules', 'show');
  policy.lists[0].subjects = [local];
  await a.send('/api/rules/activate', { body: policy });
  await app.admin({ did: alice, args: ['submit', '-', name], draft: { dids: [daemon] } });
  await app.tick();
  assert.deepEqual(blocked(), [outsider, next, local, daemon].sort());
  await a.send('/api/imports/remove', { body: { name, did: outsider }, expected: 422 });
  fail = true;
  members = [target];
  await app.tick();
  const [stale] = await admin('imports', 'verify', name);
  assert.match(stale.error, /503/);
  assert.equal(stale.verified, false);
  assert.equal(stale.count, 2);
  assert.ok(!blocked().includes(target));
  fail = false;
  await admin('pause');
  const pausedReads = reads;
  await app.tick();
  assert.equal(reads, pausedReads);
  await admin('unpause');
  await admin('release', outsider);
  members = [outsider, target];
  await app.tick();
  assert.deepEqual(blocked(), [next, local, target, daemon].sort(), 'no automatic unblocks and held members stay released');
  const list = await admin('lists', 'inspect', name);
  assert.deepEqual(new Set(list.members.map(item => item.did)), new Set([outsider, target, local, daemon]));
  await a.send('/api/imports/disconnect', { body: { name } });
  const before = reads;
  members = [];
  await app.tick();
  assert.equal(reads, before);
  const [snapshot] = await admin('imports');
  assert.equal(snapshot.mode, 'snapshot');
  assert.equal(snapshot.count, 2);
});

test('private import exceptions narrow pending work and preserve other sources and existing blocks', async t => {
  const { app, oauth, newBrowser } = await fixture(t);
  const a = newBrowser();
  const b = newBrowser();
  for (const [did, browser] of [[alice, a], [bob, b]]) {
    await app.admin({ did, args: ['invite'] });
    await signIn(browser, did);
  }
  await a.send(await begin(a, 'grant', alice), { expected: 303 });
  const shared = 'did:plc:shared';
  const independent = 'did:plc:independent';
  const base = 'at://' + bob + '/app.bsky.graph.list/';
  const sources = ['A', 'B'].map(name => base + name);
  const original = oauth.safeFetch;
  oauth.safeFetch = async url => {
    if (url.origin !== 'https://public.api.bsky.app') return original(url);
    const uri = url.searchParams.get('list');
    const name = uri.slice(-1);
    const members = name === 'A' ? [target, shared, outsider, independent] : [shared, independent];
    return Response.json({
      list: { name, uri, creator: { did: bob }, purpose: 'app.bsky.graph.defs#modlist', listItemCount: members.length },
      items: members.map((did, i) => ({ subject: { did }, uri: 'at://' + bob + '/app.bsky.graph.listitem/' + i })),
    });
  };
  const post = async (action, body) => (await a.send('/api/imports/' + action, { body })).data;
  const admin = async (...args) => (await app.admin({ did: alice, args }))[0];
  const blocked = () => [...oauth.repositories.get(alice).records.values()].map(item => item.value.subject).sort();
  await a.send('/api/rules/activate', { body: { rules: [{ name: 'Separate', subjects: [independent] }] } });
  const { previewId: stale } = await post('preview', { sources });
  const { previewId: id } = await post('preview', { sources });
  await a.send('/api/imports/inspect', { body: { id: stale }, expected: 422 });
  const result = await post('snapshot', { id, enabled: true, except: [target, independent] });
  assert.equal(result.queued, 2);
  assert.deepEqual(result.lists.map(row => row.exceptions), [2, 1]);
  await b.send('/api/imports/exceptions', { body: { name: 'A' }, expected: 422 });
  await b.send('/api/imports/restore', { body: { name: 'A', did: target }, expected: 422 });
  await post('skip', { name: 'A', did: shared });
  await post('skip', { name: 'A', did: outsider });
  await post('restore', { name: 'A', did: outsider });
  const [pending] = (await admin('history')).interruptedBatches;
  assert.deepEqual(pending.remaining.map(row => row.did), [shared]);
  assert.deepEqual(pending.remaining[0].evidence.map(ref => ref.list), ['B']);
  await app.recover();
  assert.deepEqual(blocked(), [shared]);
  await app.tick();
  assert.deepEqual(blocked(), [independent, outsider, shared].sort());
  assert.deepEqual((await admin('lists', 'why', target)).evidence, []);
  assert.ok((await post('verify', {})).every(row => row.verified));
  assert.deepEqual((await post('exceptions', { name: 'B' })).subjects, [independent]);
  await post('skip', { name: 'B', did: shared });
  await post('restore', { name: 'A', did: target });
  await app.tick();
  assert.deepEqual(blocked(), [independent, outsider, shared, target].sort());
});

test('extension codes are single use, device-scoped and separate from browser and daemon credentials', async t => {
  const { app, store, newBrowser } = await fixture(t);
  const a = newBrowser(), b = newBrowser(), device = newBrowser();
  for (const [did, browser] of [[alice, a], [bob, b]]) {
    await app.admin({ did, args: ['invite'] });
    await signIn(browser, did);
  }
  const route = '/api/extension/';
  const pair = { action: 'pair', label: 'My browser', scope: 'read' };
  await device.send(route + 'devices', { body: pair, expected: 401 });
  await a.send(route + 'devices', { body: pair, site: 'https://other.example', expected: 403 });
  await a.send(route + 'devices', { body: { ...pair, scope: 'admin' }, expected: 400 });
  for (const name of ['firefox', 'chromium']) {
    await device.send(route + name + '.zip', { expected: 401 });
    const archive = await a.send(route + name + '.zip');
    assert.equal(archive.headers['content-type'], 'application/zip');
    assert.ok(archive.text.startsWith('PK'));
    assert.ok(archive.text.includes(origin));
    assert.ok(!archive.text.includes(alice));
  }
  const { data: { id, code } } = await a.send(route + 'devices', { body: pair });
  assert.equal(store.extension(code), undefined);
  const results = await Promise.all([device.send(route + 'redeem', { body: { code } }),
    device.send(route + 'redeem', { body: { code }, expected: 401 })]);
  const { token, scope, did } = results[0].data;
  assert.equal(scope, 'read');
  assert.equal(did, alice);
  const authorization = 'Bearer ' + token;
  const command = (body, expected = 200) => device.send(route + 'command', { body, expected, authorization });
  assert.equal((await command({ action: 'status', did: bob })).data.did, alice);
  assert.equal((await command({ action: 'profile', actor: target })).data.subject, target);
  for (const action of ['block', 'release', 'keep', 'resume', 'queue', 'preview', 'pause', 'unpause', 'watch', 'allow', 'add']) {
    await command({ action, actor: target }, 403);
  }
  await a.send(route + 'command', { body: { action: 'status' }, expected: 401 });
  await device.send('/api/history', { authorization, expected: 401 });
  await device.send('/api/submissions', { authorization, body: { dids: [target] }, expected: 401 });
  const daemon = store.rotateSubmissionToken(alice);
  await device.send(route + 'command', { body: { action: 'status' }, authorization: 'Bearer ' + daemon, expected: 401 });
  const listed = await a.send(route + 'devices', { body: { action: 'list' } });
  assert.equal(listed.data[0].id, id);
  assert.ok(!listed.text.includes(code) && !listed.text.includes(token));
  assert.deepEqual((await b.send(route + 'devices', { body: { action: 'list' } })).data, []);
  assert.equal((await b.send(route + 'devices', { body: { action: 'revoke', id } })).data.revoked, false);
  assert.equal((await command({ action: 'status' })).data.did, alice);
  await app.admin({ did: alice, args: ['extension', 'revoke', id] });
  await command({ action: 'status' }, 401);
  const [pending] = await app.admin({ did: alice, args: ['extension', 'pair', 'manage', 'My laptop'] });
  const next = store.pairExtension(alice, 'Other', 'manage');
  const paired = store.redeemExtension(next.code);
  await app.admin({ did: alice, args: ['uninvite'] });
  await app.admin({ did: alice, args: ['invite'] });
  assert.equal(store.extension(paired.token), undefined);
  assert.equal(store.redeemExtension(pending.code), undefined);
});

test('extension manages individual blocks, adds to private policy, and queues only its own post preview', async t => {
  const { app, oauth, newBrowser } = await fixture(t);
  const a = newBrowser(), device = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await signIn(a, alice);
  await a.send(await begin(a, 'grant', alice), { expected: 303 });
  await a.send('/api/rules/activate', { body: { allow: [bob], rules: [{ name: 'Existing', subjects: [outsider] }],
    lists: [{ name: 'Saved', subjects: [outsider] }] } });
  const [pair] = await app.admin({ did: alice, args: ['extension', 'pair', 'manage', 'My browser'] });
  const { data } = await device.send('/api/extension/redeem', { body: { code: pair.code } });
  const call = async (action, params = {}, expected = 200) => (await device.send('/api/extension/command', {
    body: { action, ...params }, authorization: 'Bearer ' + data.token, expected,
  })).data;
  const actor = target;
  assert.equal((await call('status')).authorized, true);
  assert.deepEqual((await call('profile', { actor })).lists, ['Saved']);
  await call('block', { actor: alice }, 400);
  await call('release', { actor: '--config' }, 400);
  await call('submission-token', {}, 400);
  await call('pause');
  await call('block', { actor }, 409);
  await call('unpause');
  assert.equal((await call('block', { actor: bob })).excluded, 1);
  assert.equal((await call('block', { actor })).created, 1);
  assert.equal((await call('profile', { actor })).entry.rules[0], 'Browser extension');
  await call('release', { actor });
  assert.equal((await call('profile', { actor })).entry.kind, 'held');
  await call('resume', { actor });
  assert.equal((await call('add', { actor, list: 'Saved' })).changed, true);
  assert.equal((await call('add', { actor, list: 'Saved' })).changed, false);
  await call('allow', { actor: outsider });
  const post = { actor: alice, key: 'test123' };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.searchParams.get('uri'), 'at://' + alice + '/app.bsky.feed.post/test123');
    return Response.json({ likes: [alice, target, bob].map(did => ({ actor: { did } })) });
  });
  const preview = await call('preview', post);
  assert.equal(preview.total, 3);
  assert.deepEqual(preview.lists, ['Saved']);
  assert.deepEqual(preview.candidates, [target]);
  assert.deepEqual((await call('candidates', { id: preview.previewId, page: 1 })).candidates, [target]);
  await call('candidates', { id: pair.id, page: 1 }, 400);
  assert.equal(oauth.repositories.get(alice).records.size, 0);
  await call('queue', { id: pair.id }, 400);
  assert.equal((await call('queue', { id: preview.previewId })).queued, true);
  await call('queue', { id: preview.previewId }, 400);
  await app.recover();
  assert.equal(oauth.repositories.get(alice).records.size, 1);
  await call('keep', { actor });
  assert.equal((await call('profile', { actor })).entry.kind, 'held');
  await call('watch', { ...post, name: 'Watch likes' });
  const policy = (await a.send('/api/rules')).data;
  assert.deepEqual(policy.allow, [bob, outsider]);
  assert.deepEqual(policy.lists[0].subjects, [outsider, target]);
  assert.deepEqual(policy.rules.map(row => row.name), ['Existing', 'Watch likes']);
  assert.deepEqual(policy.rules[1].likesOf, ['at://' + alice + '/app.bsky.feed.post/test123']);
  const named = { ...post, name: 'Named likes', list: 'Saved' };
  await call('watch', { ...named, list: 'Missing' }, 409);
  await call('watch', { ...named, list: null }, 409);
  assert.equal((await call('watch', named)).changed, true);
  assert.equal((await call('watch', named)).changed, false);
  assert.equal((await call('watch', { ...post, name: 'Ungrouped' })).changed, false);
  const updated = (await a.send('/api/rules')).data;
  assert.equal(updated.rules.length, 3);
  assert.equal(updated.rules[2].list, 'Saved');
  assert.deepEqual(updated.rules[2].likesOf, policy.rules[1].likesOf);
  assert.equal((await call('disconnect')).revoked, true);
  await call('status', {}, 401);
});

test('the due queue drains multiple approvals, waits for Retry-After and resumes authorization failures only on reconnect', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { app, store, oauth, newBrowser } = await fixture(t);
  const a = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await signIn(a, alice);
  const connect = async () => a.send(await begin(a, 'grant', alice), { expected: 303 });
  await connect();
  const preview = async subject => (await a.send('/api/rules/preview', {
    body: { rules: [{ name: 'Candidates', subjects: [subject] }] },
  })).data.previewId;
  await preview('did:plc:draft');
  assert.deepEqual(store.accounts.dueAccounts(), []);
  const queue = async subject => a.send('/api/rules/queue', { body: { id: await preview(subject) } });
  await queue(target);
  await queue(bob);
  assert.deepEqual(store.accounts.dueAccounts(), [alice]);
  await app.recover();
  const repo = oauth.repositories.get(alice);
  assert.equal(repo.records.size, 2);
  assert.deepEqual(store.accounts.dueAccounts(), []);

  const original = oauth.connect.bind(oauth);
  const attempts = [];
  oauth.connect = async (...args) => {
    const client = await original(...args);
    return { async fetchHandler(...args) {
      attempts.push(Date.now());
      if (attempts.length === 1) return Response.json({}, { status: 429, headers: { 'Retry-After': '120' } });
      if (attempts.length === 2) return Response.json({}, { status: 401 });
      return client.fetchHandler(...args);
    } };
  };
  await queue(outsider);
  await app.recover();
  t.mock.timers.tick(119999);
  await app.recover();
  assert.equal(attempts.length, 1);
  t.mock.timers.tick(1);
  await app.recover();
  assert.equal(attempts[1] - attempts[0], 120000);
  assert.equal(store.accounts.interruptedPreviews(alice)[0].suspended, 'authorization');
  t.mock.timers.tick(3600000);
  await app.recover();
  assert.equal(attempts.length, 2);
  await connect();
  await app.recover();
  assert.equal(attempts.length, 3);
  assert.equal(repo.records.size, 3);
  assert.deepEqual(store.accounts.interruptedPreviews(alice), []);
});

test('extension review pages enumerate all frozen candidates once without re-fetching likes', async t => {
  const { app, newBrowser } = await fixture(t);
  const a = newBrowser(), device = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await signIn(a, alice);
  const [pair] = await app.admin({ did: alice, args: ['extension', 'pair', 'manage', 'Browser'] });
  const { data } = await device.send('/api/extension/redeem', { body: { code: pair.code } });
  const call = async body => (await device.send('/api/extension/command', {
    body, authorization: 'Bearer ' + data.token,
  })).data;
  const subjects = Array.from({ length: 53 }, (_, i) => 'did:plc:like' + i);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json({ likes: subjects.map(did => ({ actor: { did } })) });
  });
  const first = await call({ action: 'preview', actor: alice, key: 'example' });
  assert.equal(first.range.pages, 3);
  const seen = [...first.candidates];
  for (const page of [2, 3]) {
    const next = await call({ action: 'candidates', id: first.previewId, page });
    assert.equal(next.range.start, seen.length);
    seen.push(...next.candidates);
  }
  assert.deepEqual(seen.sort(), subjects.sort());
  assert.equal(requests, 1);
});

test('event streams isolate accounts and browser sessions across reconnects and revocation', { timeout: 10000 }, async t => {
  const { app, newBrowser, store } = await fixture(t);
  const a = newBrowser(), other = newBrowser(), b = newBrowser();
  await a.send('/api/events', { expected: 401 });
  for (const [did, browser] of [[alice, a], [bob, b]]) {
    await app.admin({ did, args: ['invite'] });
    await signIn(browser, did);
  }
  await signIn(other, alice);
  const first = await a.events('?did=' + bob);
  const second = await other.events();
  const third = await b.events();
  const initial = { account: alice, paused: false, refresh: true };
  assert.deepEqual(await first.next(), initial);
  assert.deepEqual(await second.next(), initial);
  assert.deepEqual(await third.next(), { ...initial, account: bob });

  // Interleave account updates. Unexpected frames fail the next assertion.
  await b.send('/api/pause', { body: {} });
  await app.admin({ did: alice, args: ['pause'] });
  assert.deepEqual(await first.next(), { ...initial, paused: true });
  assert.deepEqual(await second.next(), { ...initial, paused: true });
  assert.deepEqual(await third.next(), { ...initial, account: bob, paused: true });
  first.close();
  await other.send('/api/unpause', { body: {} });
  assert.deepEqual(await second.next(), initial);
  const reconnected = await a.events();
  assert.deepEqual(await reconnected.next(), initial);
  await a.send('/auth/logout', { body: {} });
  assert.equal(await reconnected.next(), undefined);
  await a.send('/api/events', { expected: 401 });
  await other.send('/api/pause', { body: {} });
  assert.deepEqual(await second.next(), { ...initial, paused: true });
  // Invalidate a session outside the request handler, as with expiry.
  store.endBrowser(other.cookies.get('__Host-automod'));
  await app.admin({ did: alice, args: ['unpause'] });
  assert.equal(await second.next(), undefined);
  await app.admin({ did: bob, args: ['uninvite'] });
  assert.equal(await third.next(), undefined);
  await b.send('/api/events', { expected: 401 });
});

for (const mode of ['dashboard', 'operator', 'scheduled', 'submission']) {
  test(mode + ' progress counts only committed writes while reads stay available', { timeout: 10000 }, async t => {
    const { app, oauth, newBrowser } = await fixture(t);
    const a = newBrowser(), b = newBrowser();
    await newBrowser().send('/api/progress', { expected: 401 });
    await newBrowser().send('/api/apply/start', { body: {}, expected: 401 });
    for (const [did, browser] of [[alice, a], [bob, b]]) {
      await app.admin({ did, args: ['invite'] });
      await signIn(browser, did);
    }
    await a.send(await begin(a, 'grant', alice), { expected: 303 });
    const subjects = Array.from({ length: 201 }, (_, i) => 'did:plc:s' + i);
    const policy = { rules: [{ name: 'Two batches', subjects }], lists: [{ name: 'Test' }] };
    await a.send('/api/rules/activate', { body: policy });
    const repo = oauth.repositories.get(alice);
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    repo.beforeWrite = async () => {
      if (repo.records.size === 200) {
        entered.resolve();
        await resume.promise;
        if (mode === 'operator') throw new Error('Rejected second write');
      }
    };
    const admin = (...args) => app.admin({ did: alice, args });
    const events = await a.events();
    assert.equal((await events.next()).account, alice);
    let working, receipt;
    try {
      if (mode === 'dashboard') receipt = (await a.send('/api/apply/start', { body: {}, expected: 202 })).data;
      if (mode === 'operator') [receipt] = await admin('apply', '--background');
      if (mode === 'scheduled') working = app.tick();
      if (mode === 'submission') working = app.admin({ did: alice, args: ['submit', '-'], draft: { dids: subjects } });
      await entered.promise;
      const status = (await a.send('/api/progress')).data;
      assert.deepEqual(status.lastRun.progress, { total: 201, created: 200, removed: 0, includesRemovals: false });
      assert.equal(status.lastRun.status, 'running');
      const start = await events.next();
      assert.equal(start.lastRun.id, status.lastRun.id);
      assert.equal(start.lastRun.status, 'running');
      assert.equal(start.refresh, true);
      assert.deepEqual(await events.next(), { ...status, refresh: false });
      if (receipt) assert.equal(status.lastRun.id, receipt.runId);
      assert.equal((await b.send('/api/progress')).data.lastRun, undefined);
      assert.deepEqual((await admin('progress'))[0], status);
      const page = (await a.send('/api/history/page', { body: {} })).data;
      assert.equal(page.events.length, 25);
      assert.equal(page.events.every(event => event.action === 'blocked'), true);
      assert.deepEqual(page.lastRun, status.lastRun);
      for (const path of ['rules', 'rules/active', 'rules/status', 'imports', 'lists', 'session', 'history']) {
        await a.send('/api/' + path);
      }
      await a.send('/api/lists/inspect', { body: { name: 'Test' } });
      await a.send('/api/imports/verify', { body: {} });
      await a.send('/api/plan', { body: { prune: true } });
      await a.send('/api/rules/activate', { body: policy, expected: 409 });
      await a.send('/api/apply', { body: {}, expected: 409 });
      assert.deepEqual((await admin('progress'))[0], status);
    } finally {
      resume.resolve();
      await working;
      await app.drain();
    }
    const { lastRun } = (await admin('progress'))[0];
    assert.deepEqual(await events.next(), { account: alice, paused: false, lastRun, refresh: true });
    assert.equal(lastRun.status, mode === 'operator' ? 'failed' : 'complete');
    if (mode === 'operator') assert.match(lastRun.error, /Rejected second write/);
    assert.equal(lastRun.progress.created, mode === 'operator' ? 200 : 201);
    assert.equal(lastRun.progress.created, repo.records.size);
    assert.ok(lastRun.finishedAt);
  });
}

test('extension panels independently page and consume their own previews in reverse order', async t => {
  const { app, store, newBrowser } = await fixture(t);
  const dashboard = newBrowser(), device = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await signIn(dashboard, alice);
  function pair(label) {
    const { token } = store.redeemExtension(store.pairExtension(alice, label, 'manage').code);
    return async (action, params, expected = 200) => (await device.send('/api/extension/command', {
      authorization: 'Bearer ' + token, body: { action, ...params }, expected,
    })).data;
  }
  const call = pair('One'), other = pair('Two');
  t.mock.method(globalThis, 'fetch', async url => {
    const did = url.searchParams.get('uri').endsWith('/first') ? target : outsider;
    return Response.json({ likes: [{ actor: { did } }] });
  });
  const { previewId: first } = await call('preview', { actor: alice, key: 'first' });
  const { previewId: second } = await call('preview', { actor: alice, key: 'second' });
  await other('candidates', { id: first, page: 1 }, 400);
  await other('queue', { id: second }, 400);
  for (const [id, did] of [[second, outsider], [first, target]]) {
    assert.deepEqual((await call('candidates', { id, page: 1 })).candidates, [did]);
    assert.ok((await call('queue', { id })).queued);
    await call('queue', { id }, 400);
  }
  const [history] = await app.admin({ did: alice, args: ['history'] });
  assert.deepEqual(history.interruptedBatches.map(job => job.remaining[0].did).sort(), [target, outsider].sort());
});

test('upgrading extension previews keeps only outstanding previews for their original device', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'automod-upgrade-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const old = openStore(directory);
  old.invite(alice);
  const devices = ['pending', 'queued', 'missing'].map(label =>
    old.redeemExtension(old.pairExtension(alice, label, 'manage').code));
  old.close();
  const db = openDatabase(join(directory, 'host.sqlite3'));
  try {
    db.exec('DROP TABLE extension_previews');
    db.prepare("INSERT INTO state_accounts(did,metadata) VALUES (?,'{}')").run(alice);
    for (const { id, label } of devices) {
      db.prepare('UPDATE extension_devices SET preview=? WHERE id=?').run(label, id);
      if (label !== 'missing') db.prepare('INSERT INTO state_previews VALUES (?,?,?)')
        .run(alice, label, JSON.stringify(label === 'queued' ? { runId: 'running' } : {}));
    }
  } finally { db.close(); }
  for (let pass = 0; pass < 2; pass++) {
    const store = openStore(directory);
    try {
      for (const { id, label, token } of devices) {
        assert.equal(store.extension(token).id, id);
        assert.equal(store.ownsPreview(id, label), label === 'pending');
      }
      assert.equal(store.ownsPreview(devices[1].id, 'pending'), false);
    } finally { store.close(); }
  }
});

test('daemon permissions apply to explicit and inherited actions, retry, rotation and saved memberships', async t => {
  const { app, store, newBrowser, oauth } = await fixture(t);
  const a = newBrowser(), daemon = newBrowser();
  await app.admin({ did: alice, args: ['invite'] });
  await signIn(a, alice);
  await a.send(await begin(a, 'moderate', alice), { expected: 303 });
  const list = 'News';
  const save = action => a.send('/api/rules/activate', { body: { lists: [{ name: list, action }], rules: [], allow: [] } });
  await save('mute-quotes');
  const rotate = (actions, expected = 200) =>
    a.send('/api/submission-token', { body: { action: 'rotate', list, actions }, expected });
  const actions = ['mute-quotes', 'mute-reposts'];
  const { data: { token } } = await rotate(actions);
  for (const invalid of [[], ['other'], ['mute','mute'], ['block,mute'], 'block', null]) await rotate(invalid, 400);
  const send = (value, action, expected, requestId) => daemon.send('/api/submissions', {
    authorization: 'Bearer ' + value, expected, body: { action, requestId, dids: [target] },
  });
  const status = () => app.admin({ did: alice, args: ['submission-token', 'status', list] });
  assert.deepEqual(await status(), [{ configured: true, actions }]);
  await send(token, 'block', 403);
  await send(token, 'mute', 403);
  assert.equal(oauth.repositories.get(alice).records.size, 0);
  assert.equal(store.accounts.members(alice).length, 0);
  const first = await send(token, undefined, 200, 'first');
  assert.equal(first.data.action, 'mute-quotes');
  assert.equal(store.accounts.members(alice)[0].action, 'mute-quotes');
  await save('block');
  await send(token, undefined, 403, 'first');
  await send(token, undefined, 403);
  const [rotated] = await app.admin({ did: alice, args: ['submission-token', 'rotate', list] });
  assert.deepEqual(rotated.actions, actions);
  await send(token, 'mute-reposts', 401);
  await send(rotated.token, 'mute-reposts', 200);
  const [unlisted] = await app.admin({ did: alice, args: ['submission-token', 'rotate', '--actions', 'mute'] });
  await send(unlisted.token, undefined, 403);
  await send(unlisted.token, 'block', 403);
  await send(unlisted.token, 'mute', 200);
  const [newList] = await app.admin({ did: alice, args: ['submission-token', 'rotate', list, '--actions', 'block'] });
  await send(newList.token, 'mute', 403);
  await send(newList.token, undefined, 200);
});

test('session inventory and remote sign-out isolate accounts, close live streams and preserve automation', { timeout: 10000 }, async t => {
  const { app, newBrowser, store } = await fixture(t);
  const a = newBrowser(), other = newBrowser(), b = newBrowser(), pending = newBrowser();
  const url = '/api/sessions';
  await a.send(url, { expected: 401 });
  for (const [did, browser] of [[alice, a], [bob, b]]) {
    await app.admin({ did, args: ['invite'] });
    await signIn(browser, did);
  }
  await signIn(other, alice);
  await a.send(await begin(a, 'moderate', alice), { expected: 303 });
  const callback = await begin(pending, 'login', alice);
  const paired = store.redeemExtension(store.pairExtension(alice, 'Home', 'read').code);
  const code = store.pairExtension(alice, 'Work', 'manage').code;
  const daemon = store.rotateSubmissionToken(alice);
  const otherDevice = store.redeemExtension(store.pairExtension(bob, 'Other', 'manage').code);
  const { data: { browsers, extensions }, text } = await a.send(url);
  assert.equal(browsers.length, 2);
  assert.equal(browsers[0].current, true);
  assert.equal(browsers[1].current, false);
  assert.ok(browsers.every(row => row.created && row.lastUsed && row.expires > row.created));
  assert.equal(extensions.length, 2);
  assert.ok(extensions.find(item => item.id === paired.id).lastUsed);
  for (const secret of [a.cookies.get('__Host-automod'), paired.token, daemon, code]) {
    assert.ok(!text.includes(secret) && !text.includes(createHash('sha256').update(secret).digest('hex')));
  }
  const stream = await other.events();
  await stream.next();
  const revoke = { action: 'revoke', id: browsers[1].id };
  await a.send(url, { body: revoke, site: 'https://other.example', expected: 403 });
  assert.equal((await b.send(url, { body: revoke })).data.revoked, false);
  const [inventory] = await app.admin({ did: alice, args: ['sessions', 'list'] });
  assert.equal(inventory.browsers.length, 2);
  await app.admin({ did: alice, args: ['sessions', 'revoke', revoke.id] });
  assert.equal(await stream.next(), undefined);
  await other.send(url, { expected: 401 });
  const mine = await a.events();
  await mine.next();
  const result = await a.send(url, { body: { action: 'revoke-all' } });
  assert.deepEqual(result.data, { browsers: 1, extensions: 2, signedOut: true });
  assert.equal(await mine.next(), undefined);
  assert.equal(a.cookies.size, 0);
  assert.equal((await pending.send(callback, { expected: 303 })).headers.location, '/?auth=failed');
  assert.equal(store.extension(paired.token), undefined);
  assert.equal(store.redeemExtension(code), undefined);
  assert.equal(store.extension(otherDevice.token).did, bob);
  assert.equal(store.submissionScope(daemon).did, alice);
  assert.equal((await app.admin({ did: alice, args: ['connection'] }))[0].authorized, true);
  await b.send(url);
  await app.admin({ did: bob, args: ['sessions', 'revoke-all'] });
  await b.send(url, { expected: 401 });
});

test('a slow scheduled account can be paused while another account finishes its own check', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const secondFinished = Promise.withResolvers();
  const cadence = 60_000;
  const { app, oauth, newBrowser } = await fixture(t, { async run(args, options) {
    await runCommand(args, options);
    if (args[0] === 'tick' && options.expectedAccount === bob) secondFinished.resolve();
  } });
  for (const did of [alice, bob]) {
    const browser = newBrowser();
    await app.admin({ did, args: ['invite'] });
    await signIn(browser, did);
    await browser.send(await begin(browser, 'grant', did), { expected: 303 });
    await app.admin({ did, args: ['rules', 'activate', '-'],
      draft: { rules: [{ name: 'Blocks', subjects: did === alice
        ? Array.from({ length: 201 }, (_, i) => 'did:plc:s' + i) : [target, outsider] }] } });
  }
  const repo = oauth.repositories.get(alice);
  repo.beforeWrite = async () => { entered.resolve(); await finish.promise; };
  const startedAt = Date.now();
  const scheduled = app.tick(cadence, startedAt);
  let pausing;
  try {
    await entered.promise;
    await secondFinished.promise;
    assert.equal(repo.records.size, 0);
    assert.equal(oauth.repositories.get(bob).records.size, 2);
    const [before] = await app.admin({ did: bob, args: ['progress'] });
    await app.tick(cadence, startedAt + 1);
    assert.deepEqual((await app.admin({ did: bob, args: ['progress'] }))[0], before);
    await app.tick(cadence, startedAt + cadence);
    const [next] = await app.admin({ did: bob, args: ['progress'] });
    assert.notEqual(next.lastRun.id, before.lastRun.id);
    pausing = app.admin({ did: alice, args: ['pause'] });
  } finally {
    finish.resolve();
    await Promise.all([scheduled, pausing]);
  }
  assert.equal(repo.records.size, 200, 'pause took effect at the write checkpoint');
  assert.equal((await app.admin({ did: alice, args: ['progress'] }))[0].paused, true);
  await app.admin({ did: alice, args: ['apply'] });
  assert.equal(repo.records.size, 201, 'explicit apply remains available when paused');
});

test('like scan metrics stay account-local across SSE reconnect and Stop aborts the active request', { timeout: 10000 }, async t => {
  const { app, oauth, newBrowser } = await fixture(t);
  const a = newBrowser(), b = newBrowser();
  for (const [did, browser] of [[alice, a], [bob, b]]) {
    await app.admin({ did, args: ['invite'] });
    await signIn(browser, did);
  }
  await a.send(await begin(a, 'grant', alice), { expected: 303 });
  const post = 'at://' + target + '/app.bsky.feed.post/liked';
  await a.send('/api/rules/activate', { body: { rules: [{ name: 'Scan', likesOf: [post] }] } });
  const pending = Promise.withResolvers();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    requests++;
    if (requests === 1) return Response.json({ likes: [{ actor: { did: target } }], cursor: 'next' });
    pending.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const { data: { runId } } = await a.send('/api/apply/start', { body: {}, expected: 202 });
  const signal = await pending.promise;
  const stream = await a.events();
  const other = await b.events();
  try {
    const current = (await stream.next()).lastRun;
    assert.equal(current.id, runId);
    assert.equal(current.metrics.phase, 'likes');
    assert.equal(current.metrics.likes, 1);
    assert.equal(current.metrics.postsChecked, 0);
    assert.equal(current.metrics.readRequests, 2);
    assert.equal((await other.next()).lastRun, undefined);
    assert.deepEqual((await app.admin({ did: alice, args: ['progress'] }))[0].lastRun, current);
    await a.send('/api/stop', { body: { id: runId } });
    assert.ok(signal.aborted);
    const stopped = (await a.send('/api/progress')).data.lastRun;
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.metrics.phase, undefined);
    assert.equal(stopped.metrics.writeRequests, 0);
    assert.equal(stopped.unavailable, undefined);
    assert.equal(requests, 2);
    assert.equal(oauth.repositories.get(alice).records.size, 0);
  } finally {
    stream.close();
    other.close();
  }
});
