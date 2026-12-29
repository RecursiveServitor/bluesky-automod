import { generateKeyPairSync } from 'node:crypto';
import { AtprotoHandleResolverNode, JoseKey, NodeOAuthClient } from '@atproto/oauth-client-node';
import { createSafeFetch } from '@atproto-labs/fetch-node';
import { flowSeconds } from './store.mjs';

export const loginScope = 'atproto';
const blockPermission = 'repo:app.bsky.graph.block';
export const blockScope = loginScope + ' ' + blockPermission + '?action=create&action=delete';

const audience = 'did:web:api.bsky.app#bsky_appview';
const muteMethods = ['actor.getProfiles', 'graph.muteActor', 'graph.unmuteActor'].map(name => 'rpc:app.bsky.' + name);
export const moderationScope = [blockScope, ...muteMethods.map(method => method + '?aud=' + audience.replace('#', '%23'))].join(' ');

export function hasMuteGrant(credential, did) {
  return hasBlockGrant(credential, did) && credential.tokenSet.scope.includes('rpc:');
}

export function hasBlockGrant(credential, did) {
  const tokens = credential?.tokenSet;
  if (tokens?.sub !== did || typeof tokens.refresh_token !== 'string' || !tokens.refresh_token ||
      typeof tokens.scope !== 'string') return false;
  const scopes = new Set(tokens.scope.trim().split(/\s+/));
  if (!scopes.delete(loginScope)) return false;
  const methods = new Set();
  for (const scope of scopes) {
    if (!scope.startsWith('rpc:')) continue;
    const [method, query, extra] = scope.split('?');
    const params = new URLSearchParams(query);
    if (!muteMethods.includes(method) || methods.has(method) || extra !== undefined ||
        params.size !== 1 || params.get('aud') !== audience) return false;
    methods.add(method);
  }
  if (methods.size && methods.size !== muteMethods.length) return false;
  if (scopes.size !== methods.size + 1) return false;
  for (const scope of scopes) {
    if (scope.startsWith('rpc:')) continue;
    const [resource, params, extra] = scope.split('?');
    if (resource !== blockPermission || !params || extra !== undefined) return false;
    const entries = [...new URLSearchParams(params)];
    return entries.length === 2 && entries.every(([name]) => name === 'action') &&
      new Set(entries.map(([, action]) => action)).size === 2 &&
      entries.every(([, action]) => action === 'create' || action === 'delete');
  }
  return false;
}

function temporaryValues() {
  const values = new Map();
  return {
    async set(key, value) { values.set(key, value); },
    async get(key) { return values.get(key); },
    async del(key) { values.delete(key); },
  };
}

export async function createOAuth(origin, store, networkFetch = globalThis.fetch) {
  const keys = store.values('client');
  let jwk = await keys.get('signing-key');
  if (!jwk) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    jwk = { ...privateKey.export({ format: 'jwk' }), kid: 'automod-1', alg: 'ES256', key_ops: ['sign'] };
    await keys.set('signing-key', jwk);
  }
  const keyset = [await JoseKey.fromJWK(jwk)];
  const safeFetch = createSafeFetch({ fetch: networkFetch, responseMaxSize: 4 * 1024 * 1024, allowImplicitRedirect: true });
  const handleResolver = new AtprotoHandleResolverNode({ fetch: networkFetch, safeFetch });
  const grants = store.values('grants');
  const locks = new Map();
  async function requestLock(name, work) {
    const previous = locks.get(name);
    let release;
    const current = new Promise(resolve => { release = resolve; });
    locks.set(name, current);
    try {
      await previous;
      return await work();
    } finally {
      if (locks.get(name) === current) locks.delete(name);
      release();
    }
  }

  function client(stateStore, sessionStore) {
    return new NodeOAuthClient({
      clientMetadata: {
        client_id: origin + '/oauth/client.json',
        client_name: 'Bluesky automod',
        client_uri: origin + '/',
        redirect_uris: [origin + '/oauth/callback'],
        scope: moderationScope,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        application_type: 'web',
        token_endpoint_auth_method: 'private_key_jwt',
        token_endpoint_auth_signing_alg: 'ES256',
        dpop_bound_access_tokens: true,
        jwks_uri: origin + '/oauth/jwks.json',
      },
      keyset, stateStore, sessionStore, fetch: networkFetch, safeFetch, handleResolver, requestLock,
    });
  }

  const identity = client(temporaryValues(), temporaryValues());
  const flowStore = id => store.values('flow:' + id, flowSeconds);

  async function resolvePds(did) {
    const { didDoc } = await identity.identityResolver.resolve(did);
    const service = didDoc.service?.find(service =>
      (service.id === '#atproto_pds' || service.id === did + '#atproto_pds') &&
      service.type === 'AtprotoPersonalDataServer');
    const endpoint = service?.serviceEndpoint;
    if (typeof endpoint !== 'string') throw new Error('This account has no AT Protocol data server.');
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('This account has an unsupported AT Protocol data server address.');
    }
    return url.origin;
  }

  return {
    metadata: identity.clientMetadata,
    jwks: identity.jwks,
    safeFetch,
    resolvePds,
    async authorize(flow, did, mode) {
      const oauth = client(flowStore(flow), temporaryValues());
      try {
        return await oauth.authorize(did, { scope: mode === 'login' ? loginScope : mode === 'moderate' ? moderationScope : blockScope });
      } finally {
        await oauth[Symbol.asyncDispose]();
      }
    },
    async callback(flow, params) {
      // Only a verified grant callback may replace an existing automation session.
      const staged = temporaryValues();
      const oauth = client(flowStore(flow), staged);
      try {
        const { session } = await oauth.callback(params);
        return { did: session.did, credential: await staged.get(session.did) };
      } finally {
        await oauth[Symbol.asyncDispose]();
      }
    },
    async acceptGrant(did, credential, mode = 'grant') {
      if (!hasBlockGrant(credential, did) || hasMuteGrant(credential, did) !== (mode === 'moderate')) {
        throw new Error('Bluesky did not grant the requested automation permissions.');
      }
      await grants.set(did, credential);
    },
    async hasMutes(did) {
      return hasMuteGrant(await grants.get(did), did);
    },
    async hasGrant(did) {
      return hasBlockGrant(await grants.get(did), did);
    },
    async revokeGrant(did, credential) {
      const staged = temporaryValues();
      await staged.set(did, credential);
      const oauth = client(temporaryValues(), staged);
      try {
        await oauth.revoke(did);
      } finally {
        await oauth[Symbol.asyncDispose]();
      }
    },
    async connect(did, origin) {
      if (!hasBlockGrant(await grants.get(did), did)) throw new Error('Connect Bluesky block automation first.');
      const oauth = client(temporaryValues(), grants);
      try {
        const session = await oauth.restore(did);
        const info = await session.getTokenInfo(false);
        if (info.sub !== did || new URL(info.aud).origin !== origin ||
            !hasBlockGrant(await grants.get(did), did)) {
          throw new Error('The account server or block permission changed. Reconnect Bluesky automation.');
        }
        return session;
      } catch (error) {
        await oauth[Symbol.asyncDispose]();
        if (error.message.includes('Reconnect Bluesky')) throw Object.assign(error, { authorization: true });
        throw new Error('Could not restore Bluesky automation. Try again or reconnect the account.');
      }
    },
    async close() {
      await identity[Symbol.asyncDispose]();
      await handleResolver[Symbol.asyncDispose]();
      await safeFetch.destroy();
    },
  };
}
