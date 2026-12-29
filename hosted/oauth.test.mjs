import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { blockScope, createOAuth, loginScope } from './oauth.mjs';
import { openStore } from './store.mjs';

const origin = 'https://automod.example';
const issuer = 'https://issuer.example';
const pds = 'https://pds.example';
const did = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';

test('AT Protocol SDK exchanges a signed-in identity separately from a renewable block grant', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'automod-sdk-test-'));
  let store = openStore(directory);
  const scopes = [];
  let pushed;
  const signers = [];
  let refreshes = 0;
  let revocations = 0;

  async function fetchMock(input, init) {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const response = value => {
      const result = Response.json(value);
      Object.defineProperty(result, 'url', { value: url.href });
      return result;
    };
    if (url.hostname === 'plc.directory' && decodeURIComponent(url.pathname) === '/' + did) {
      return response({ id: did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }] });
    }
    if (url.href === pds + '/.well-known/oauth-protected-resource') {
      return response({ resource: pds, authorization_servers: [issuer] });
    }
    if (url.href === issuer + '/.well-known/oauth-authorization-server') {
      return response({
        issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token',
        pushed_authorization_request_endpoint: issuer + '/oauth/par', revocation_endpoint: issuer + '/oauth/revoke',
        protected_resources: [pds], grant_types_supported: ['authorization_code', 'refresh_token'],
        scopes_supported: ['atproto'], response_types_supported: ['code'],
        response_modes_supported: ['query'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['private_key_jwt'],
        token_endpoint_auth_signing_alg_values_supported: ['ES256'], dpop_signing_alg_values_supported: ['ES256'],
        authorization_response_iss_parameter_supported: true, require_pushed_authorization_requests: true,
        client_id_metadata_document_supported: true,
      });
    }
    if (url.origin === issuer && url.pathname.startsWith('/oauth/')) {
      assert.ok(req.headers.get('dpop'));
      const body = new URLSearchParams(await req.text());
      assert.ok(body.get('client_assertion'));
      signers.push(JSON.parse(Buffer.from(body.get('client_assertion').split('.')[0], 'base64url')).kid);
      assert.equal(body.get('client_id'), origin + '/oauth/client.json');
      if (url.pathname === '/oauth/par') {
        pushed = body;
        scopes.push(body.get('scope'));
        return response({ request_uri: 'urn:ietf:params:oauth:request_uri:unit-test', expires_in: 60 });
      }
      if (url.pathname === '/oauth/token') {
        const refresh = body.get('grant_type') === 'refresh_token';
        if (refresh) {
          assert.equal(body.get('refresh_token'), 'test-refresh');
          refreshes++;
        } else {
          assert.equal(body.get('code'), 'test-code');
          assert.ok(body.get('code_verifier'));
        }
        return response({
          token_type: 'DPoP', access_token: refresh ? 'test-refreshed' : 'test-token',
          refresh_token: 'test-refresh', expires_in: 3600, scope: refresh ? blockScope : pushed.get('scope'), sub: did,
        });
      }
      if (url.pathname === '/oauth/revoke') {
        revocations++;
        return response({});
      }
    }
    if (url.href === pds + '/xrpc/com.atproto.repo.createRecord') {
      assert.equal(req.headers.get('Authorization'), 'DPoP test-refreshed');
      assert.ok(req.headers.get('dpop'));
      return response({ cid: 'created' });
    }
    throw new Error('Unmocked OAuth request to ' + url.href);
  }

  let oauth = await createOAuth(origin, store, fetchMock);
  t.after(async () => {
    await oauth.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(oauth.metadata.token_endpoint_auth_method, 'private_key_jwt');
  assert.equal(oauth.jwks.keys[0].d, undefined);
  const publicKey = oauth.jwks.keys[0].x;
  assert.equal(await oauth.resolvePds(did), pds);
  async function flow(id, mode) {
    const url = await oauth.authorize(id, did, mode);
    assert.equal(url.origin, issuer);
    return oauth.callback(id, new URLSearchParams({
      state: pushed.get('state'), code: 'test-code', iss: issuer,
    }));
  }
  const login = await flow('read-only', 'login');
  assert.equal(login.did, did);
  assert.equal(login.credential.tokenSet.scope, loginScope);
  assert.equal(await oauth.hasGrant(did), false);
  const original = oauth.jwks.keys[0].kid;
  const { prepared } = await oauth.signingKeys(['prepare']);
  assert.deepEqual(oauth.jwks.keys.map(k => k.kid), [original, prepared]);
  assert.ok(oauth.jwks.keys.every(k => !k.d));
  await oauth.authorize('write-enabled', did, 'grant');
  const staged = await oauth.signingKeys(['activate', prepared]);
  assert.deepEqual(staged.previous, [{ kid: original, grants: 0, flows: 1 }]);
  await assert.rejects(oauth.signingKeys(['retire', original]), /still in use/);
  const authorization = await oauth.callback('write-enabled', new URLSearchParams({
    state: pushed.get('state'), code: 'test-code', iss: issuer,
  }));
  assert.equal(signers.at(-1), original);
  assert.deepEqual(scopes, [loginScope, blockScope]);
  authorization.credential.tokenSet.expires_at = '2020-01-01T00:00:00.000Z';
  await oauth.acceptGrant(did, authorization.credential);
  await oauth.close();
  store.close();

  store = openStore(directory);
  oauth = await createOAuth(origin, store, fetchMock);
  assert.equal(oauth.jwks.keys[1].x, publicKey);
  const keys = await oauth.signingKeys(['status']);
  assert.deepEqual(keys.previous, [{ kid: original, grants: 1, flows: 0 }]);
  await assert.rejects(oauth.signingKeys(['retire', original]), /still in use/);
  await flow('new-login', 'login');
  assert.equal(signers.at(-1), prepared);
  const session = await oauth.connect(did, pds);
  const response = await session.fetchHandler(pds + '/xrpc/com.atproto.repo.createRecord', { method: 'POST' });
  assert.equal((await response.json()).cid, 'created');
  assert.equal(refreshes, 1);
  assert.equal(signers.at(-1), original);
  assert.equal(await oauth.hasGrant(did), true);

  const removed = store.takeGrant(did);
  assert.equal(await oauth.hasGrant(did), false);
  await oauth.revokeGrant(did, removed);
  assert.equal(revocations, 1);
  assert.equal(signers.at(-1), original);
  await oauth.signingKeys(['retire', original]);
  await assert.rejects(oauth.signingKeys(['retire', prepared]), /previous/);
  assert.deepEqual(oauth.jwks.keys.map(k => k.kid), [prepared]);
  assert.equal(await oauth.hasGrant(did), false);
});
