import { applyBatch } from './batched-repository.mjs';
import assert from 'node:assert/strict';
import { blockScope, hasBlockGrant, loginScope, moderationScope, hasMuteGrant } from '../hosted/oauth.mjs';

export const origin = 'https://automod.example';
export const pds = 'https://pds.example';
export const alice = 'did:plc:alice';
export const bob = 'did:plc:bob';
export const outsider = 'did:plc:outsider';
export const target = 'did:plc:target';
export const collection = 'app.bsky.graph.block';

export function credential(did, scope) {
  return { tokenSet: { sub: did, scope, refresh_token: 'private-test-refresh-token' } };
}

export function mockOAuth(store) {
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
      return { did: subject, credential: credential(subject, mode === 'moderate' ? moderationScope : mode === 'grant' ? blockScope : loginScope) };
    },
    async acceptGrant(did, auth) {
      assert.equal(hasBlockGrant(auth, did), true);
      await grants.set(did, auth);
    },
    async revokeGrant(did, credential) {
      assert.equal(credential.tokenSet.sub, did);
      assert.equal(await grants.get(did), undefined);
    },
    async hasMutes(did) {
      return hasMuteGrant(await grants.get(did), did);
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
          if (path.includes('/xrpc/app.bsky.')) {
            assert.equal(init.headers['atproto-proxy'], 'did:web:api.bsky.app#bsky_appview');
            assert.ok(hasMuteGrant(await grants.get(did), did));
            const mutes = repositories.get(did).mutes ??= new Map();
            const url = new URL(path);
            if (url.pathname.endsWith('.getProfiles')) {
              return Response.json({ profiles: url.searchParams.getAll('actors').map(actor => {
                const mask = mutes.get(actor) ?? 0;
                return { did: actor, viewer: { muted: mask === 7, mutedOnlyReposts: mask === 1 || mask === 3,
                  mutedOnlyQuoteposts: mask === 2 || mask === 3 } };
              }) });
            }
            const { actor, onlyReposts, onlyQuoteposts } = JSON.parse(init.body);
            if (path.endsWith('.unmuteActor')) mutes.delete(actor);
            else {
              assert.ok(path.endsWith('.muteActor'));
              mutes.set(actor, ((onlyReposts ? 1 : 0) | (onlyQuoteposts ? 2 : 0)) || 7);
            }
            return new Response(null, { status: 204 });
          }
          await repositories.get(did).beforeWrite?.();
          const body = JSON.parse(init.body);
          assert.equal(body.repo, did);
          const repo = repositories.get(did);
          const uri = 'at://' + did + '/' + collection + '/' + body.rkey;
          assert.equal(body.swapCommit, repo.head);
          const head = 'commit-' + ++next;
          if (path.endsWith('.applyWrites')) {
            const batch = applyBatch(repo.records, body, head);
            repo.records = batch.records;
            repo.head = head;
            return Response.json(batch.response);
          }
          repo.head = head;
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
