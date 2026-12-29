import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { blockScope, hasBlockGrant } from '../hosted/oauth.mjs';
import { flowSeconds, openStore, sessionSeconds } from '../hosted/store.mjs';
import { check } from './property.mjs';

const dids = ['amy', 'bea', 'cam'].map(name => 'did:plc:' + name);
const subject = fc.constantFrom(...dids);
const resource = 'repo:app.bsky.graph.block';

function credential(did, scope, refresh = 'refresh-value') {
  return { tokenSet: { sub: did, scope, refresh_token: refresh } };
}

test('block OAuth permission rejects extra scopes, malformed action lists, and unusable tokens', async () => {
  const cases = fc.record({
    did: subject,
    reversed: fc.boolean(),
    ownerMismatch: fc.boolean(),
    change: fc.constantFrom(
      'none', 'missing identity', 'wrong collection', 'missing delete', 'extra action', 'duplicate action',
      'extra parameter', 'extra query marker', 'extra scope', 'absent refresh', 'non-string refresh',
    ),
  });
  await check(fc.property(cases, ({ did, reversed, ownerMismatch, change }) => {
    const actions = reversed ? 'action=delete&action=create' : 'action=create&action=delete';
    const prefix = 'atproto ' + resource + '?';
    const modifications = {
      'missing identity': resource + '?' + actions,
      'wrong collection': 'atproto repo:app.bsky.feed.post?' + actions,
      'missing delete': prefix + 'action=create',
      'extra action': prefix + actions + '&action=update',
      'duplicate action': prefix + 'action=create&action=create',
      'extra parameter': prefix + actions + '&extra=value',
      'extra query marker': prefix + actions + '?suffix',
      'extra scope': prefix + actions + ' transition:generic',
    };
    const scope = modifications[change] ?? prefix + actions;
    const token = change === 'absent refresh' ? '' : change === 'non-string refresh' ? 23 : 'renewable';
    const owner = ownerMismatch ? dids.find(account => account !== did) : did;
    assert.equal(hasBlockGrant(credential(did, scope, token), owner), change === 'none' && !ownerMismatch);
  }), 300);
});

const activity = fc.array(fc.oneof(
  fc.record({ kind: fc.constantFrom('invite', 'uninvite', 'grant', 'withdraw', 'revoke-all'), did: subject }),
  fc.record({ kind: fc.constant('browser'), did: subject, slot: fc.nat(4) }),
  fc.record({ kind: fc.constant('remote'), did: subject, slot: fc.nat(4) }),
  fc.record({ kind: fc.constant('sign-out'), slot: fc.nat(4) }),
  fc.record({ kind: fc.constant('flow'), did: subject, slot: fc.nat(4) }),
  fc.record({ kind: fc.constant('callback'), slot: fc.nat(4) }),
  fc.record({ kind: fc.constant('advance'), seconds: fc.constantFrom(0, 1, flowSeconds - 1, flowSeconds, sessionSeconds) }),
  fc.record({ kind: fc.constant('restart') }),
), { minLength: 10, maxLength: 45 });

test('hosted account and session state survive restarts without restoring expired or revoked authority', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'automod-properties-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  let clock = 0;
  t.mock.method(Date, 'now', () => clock * 1000);

  await check(fc.asyncProperty(subject, activity, async (first, operations) => {
    const directory = await mkdtemp(join(scratch, 'case-'));
    let store = openStore(directory);
    const invited = new Set();
    const granted = new Set();
    const browsers = new Map();
    const flows = new Map();
    clock = 1_000_000;
    try {
      const revokeThenReadmit = [
        { kind: 'invite', did: first }, { kind: 'grant', did: first },
        { kind: 'browser', did: first, slot: 0 }, { kind: 'flow', did: first, slot: 0 },
        { kind: 'uninvite', did: first }, { kind: 'restart' }, { kind: 'invite', did: first },
        { kind: 'callback', slot: 0 },
      ];
      for (const { kind, did, slot, seconds } of [...revokeThenReadmit, ...operations]) {
        const grantStore = store.values('grants');
        switch (kind) {
          case 'invite':
            store.invite(did);
            invited.add(did);
            break;
          case 'uninvite':
          case 'revoke-all':
            if (kind === 'uninvite') {
              store.uninvite(did);
              invited.delete(did);
              granted.delete(did);
            } else store.signOutEverywhere(did);
            for (const entry of [...browsers.values(), ...flows.values()]) {
              if (entry.did === did) entry.removed = true;
            }
            break;
          case 'grant':
            if (invited.has(did)) {
              await grantStore.set(did, credential(did, blockScope));
              granted.add(did);
            }
            break;
          case 'withdraw':
            assert.equal(store.takeGrant(did)?.tokenSet.sub, granted.has(did) ? did : undefined);
            granted.delete(did);
            break;
          case 'browser':
            if (invited.has(did)) {
              const value = store.startBrowser(did);
              const current = store.sessions(did, store.browser(value)).filter(s => s.current);
              assert.equal(current.length, 1);
              browsers.set(slot, { did, value, id: current[0].id, expires: clock + sessionSeconds });
            }
            break;
          case 'remote': {
            const entry = browsers.get(slot);
            if (entry) {
              const removed = store.revokeSession(did, entry.id);
              assert.equal(!!removed, entry.did === did && !entry.removed && clock < entry.expires);
              if (removed) entry.removed = true;
            }
          }
            break;
          case 'sign-out': {
            const entry = browsers.get(slot);
            if (entry) {
              store.endBrowser(entry.value);
              entry.removed = true;
            }
            break;
          }
          case 'flow':
            if (invited.has(did)) {
              const flow = store.startFlow(did, 'login');
              assert.ok(flow);
              flows.set(slot, { did, value: flow.value, expires: clock + flowSeconds });
            }
            break;
          case 'callback': {
            const entry = flows.get(slot);
            const claimed = store.claimFlow(entry?.value);
            const expected = entry && !entry.removed && clock < entry.expires ? entry.did : undefined;
            assert.equal(claimed?.did, expected);
            if (entry) entry.removed = true;
            assert.equal(store.claimFlow(entry?.value), undefined, 'callback must be single-use');
            break;
          }
          case 'advance':
            clock += seconds;
            store.prune();
            break;
          case 'restart':
            store.close();
            store = openStore(directory);
            break;
        }
        assert.deepEqual(store.enabled(), [...granted].sort());
        for (const account of dids) assert.equal(store.admitted(account), invited.has(account));
        for (const entry of browsers.values()) {
          const expected = !entry.removed && clock < entry.expires ? entry.did : undefined;
          assert.equal(store.browser(entry.value)?.did, expected);
        }
      }
    } finally {
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }), 95);
});
