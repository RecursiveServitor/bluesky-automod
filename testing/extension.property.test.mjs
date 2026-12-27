import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as fc from 'fast-check';
import { check } from './property.mjs';
import { blueskyContext } from '../extension/context.js';
import { extensionArchive } from '../extension/build.mjs';
import { openStore, flowSeconds } from '../hosted/store.mjs';

test('popup recognizes only Bluesky targets and drops all query and fragment information', async () => {
  const actors = fc.constantFrom('did:plc:a', 'did:web:example.com', 'alice.example', 'b.bsky.social');
  await check(fc.property(actors, fc.constantFrom('profile', 'post', 'list'), fc.string(), fc.string(),
    (actor, type, query, hash) => {
      const suffix = type === 'profile' ? '' : (type === 'post' ? '/post/' : '/lists/') + 'abc-123';
      const path = '/profile/' + encodeURIComponent(actor) + suffix + '/?' + encodeURIComponent(query) + '#' + encodeURIComponent(hash);
      assert.deepEqual(blueskyContext('https://bsky.app' + path),
        { type, actor, ...(suffix && { key: 'abc-123' }) });
      for (const host of ['https://bsky.app.example', 'https://x@bsky.app', 'https://example.com', 'http://bsky.app',
        'https://bsky.app:9999', 'https://bsky.app@example.com']) assert.equal(blueskyContext(host + path), undefined);
    }), 250);
  for (const path of ['/', '/search', '/profile/%', '/profile/abc', '/profile/a.example/post/one/extra',
    '/profile/a.example/lists/a%2Fb', '/profile/a.example%2Fpost%2Fx', '/profile/a.example/feed/key']) {
    assert.equal(blueskyContext('https://bsky.app' + path), undefined);
  }
  assert.equal(blueskyContext(), undefined);
});

test('extension packages contain only the selected host, activeTab and local storage permissions', async () => {
  const origin = 'https://automod.example:8443';
  for (const name of ['firefox', 'chromium']) {
    const bytes = await extensionArchive(origin, name);
    const entries = new Map();
    let offset = 0;
    while (bytes.readUInt32LE(offset) === 0x04034b50) {
      const start = offset + 30;
      const end = start + bytes.readUInt16LE(offset + 26);
      const next = end + bytes.readUInt32LE(offset + 18);
      entries.set(bytes.toString('utf8', start, end), bytes.subarray(end, next));
      offset = next;
    }
    const manifest = JSON.parse(entries.get('manifest.json'));
    assert.deepEqual(manifest.permissions, ['activeTab', 'storage']);
    assert.deepEqual(manifest.host_permissions, ['https://automod.example/*']);
    assert.equal(manifest.content_scripts, undefined);
    assert.equal(manifest.background, undefined);
    assert.equal(!!manifest.browser_specific_settings, name === 'firefox');
    assert.ok(entries.has(manifest.action.default_popup));
    assert.ok(entries.get('config.js').toString().includes(origin));
    assert.equal(entries.size, 7);
  }
  for (const invalid of ['http://example.com', 'https://*.example.com', origin + '/extra', 'https://user@example.com']) {
    await assert.rejects(extensionArchive(invalid, 'firefox'));
  }
});

test('pairing expiry, hash-only persistence and device revocation survive restarts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'automod-device-'));
  const did = 'did:plc:owner';
  let store = openStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const start = Date.now();
  const clock = t.mock.method(Date, 'now', () => start);
  store.invite(did);
  const old = store.pairExtension(did, 'Expired', 'read');
  const current = store.pairExtension(did, 'Current', 'manage');
  const device = store.redeemExtension(current.code);
  store.close();
  const { readFile } = await import('node:fs/promises');
  const raw = await readFile(join(dir, 'host.sqlite3'));
  for (const secret of [old.code, current.code, device.token]) assert.equal(raw.includes(secret), false);
  store = openStore(dir);
  clock.mock.mockImplementation(() => start + flowSeconds * 1000);
  assert.equal(store.redeemExtension(old.code), undefined);
  assert.equal(store.redeemExtension(current.code), undefined);
  assert.equal(store.extension(device.token).scope, 'manage');
  assert.equal(store.extensions(did).length, 1);
  assert.equal(store.revokeExtension(did, device.id), true);
  store.close();
  store = openStore(dir);
  assert.equal(store.extension(device.token), undefined);
});
