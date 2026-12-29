import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { JoseKey } from '@atproto/oauth-client-node';
import { RequestError } from '../dashboard/http.mjs';

function generate(kid) {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { ...privateKey.export({ format: 'jwk' }), kid, alg: 'ES256', key_ops: ['sign'] };
}

export async function signingKeys(store) {
  const client = store.values('client');
  const stored = await client.get('signing-key');
  // Older releases stored a single JWK. Preserve its exact key ID and public coordinates.
  let ring = stored?.active ? stored : { active: stored ?? generate('automod-1'), previous: [] };
  if (!stored) await client.set('signing-key', ring);
  const load = jwk => JoseKey.fromJWK(jwk);
  let keys = await Promise.all([ring.active, ...ring.previous, ...(ring.next ? [ring.next] : [])].map(load));
  let changing = false;
  let pending = 0;

  function status() {
    const refs = store.signingReferences();
    const counts = ({ kid }) => {
      const bound = refs.filter(ref => ref.kid === kid);
      return { kid, grants: bound.filter(r => r.type === 'grants').length, flows: bound.filter(r => r.type === 'flows').length };
    };
    return {
      active: counts(ring.active), prepared: ring.next?.kid ?? null, previous: ring.previous.map(counts),
      unknown: refs.filter(ref => !keys.some(key => key.kid === ref.kid)).length, pending,
    };
  }

  async function change([action, kid, ...extra]) {
    if (extra.length || !['status', 'prepare', 'activate', 'retire'].includes(action) ||
        (['activate', 'retire'].includes(action) ? typeof kid !== 'string' : kid !== undefined)) {
      throw new RequestError(400, 'Choose status, prepare, activate KID or retire KID.');
    }
    if (action === 'status') return status();
    if (changing) throw new RequestError(409, 'A signing key update is already running.');
    changing = true;
    try {
      let next, updated;
      if (action === 'prepare') {
        if (ring.next) return status();
        next = { ...ring, next: generate('automod-' + randomUUID()) };
        updated = [...keys, await load(next.next)];
      } else if (action === 'activate') {
        if (kid !== ring.next?.kid) throw new RequestError(409, 'Activate the prepared key by ID.');
        next = { active: ring.next, previous: [ring.active, ...ring.previous] };
        updated = [keys.at(-1), ...keys.slice(0, -1)];
      } else {
        const { previous, unknown } = status();
        const key = previous.find(item => item.kid === kid);
        if (!key) throw new RequestError(409, 'Only a previous signing key can be retired.');
        if (pending || unknown || key.grants || key.flows) {
          throw new RequestError(409, 'Signing key is still in use. Check grants, pending sign-ins and key bindings.');
        }
        next = { ...ring, previous: ring.previous.filter(jwk => jwk.kid !== kid) };
        updated = keys.filter(key => key.kid !== kid);
      }
      await client.set('signing-key', next);
      ring = next;
      keys = updated;
      return status();
    } finally { changing = false; }
  }

  return {
    change,
    get all() { return keys; },
    get jwks() { return { keys: keys.map(key => key.publicJwk) }; },
    // The SDK removes flow state before exchanging its code. Cover this gap, and
    // authorization requests that have not yet persisted their state.
    async duringExchange(work) {
      pending++;
      try { return await work(); } finally { pending--; }
    },
  };
}
