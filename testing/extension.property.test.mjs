import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as fc from 'fast-check';
import { unpack } from './archive.mjs';
import { check } from './property.mjs';
import { blueskyContext } from '../extension/context.js';
import { deviceStorage } from '../extension/storage.js';
import { extensionArchive } from '../extension/build.mjs';
import { openStore, flowSeconds } from '../hosted/store.mjs';

test('trusted storage setup never falls back when a supported access restriction fails', async () => {
  const local = {
    async setAccessLevel({ accessLevel }) {
      assert.equal(accessLevel, 'TRUSTED_CONTEXTS');
      throw new Error('Permission refused');
    },
    async get() { assert.fail('Read before access restriction'); },
  };
  await assert.rejects(deviceStorage(local), /Permission refused/);
});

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

test('extension packages keep inline controls optional and restrict site access to Bluesky and the paired host', async () => {
  const origin = 'https://automod.example:8443';
  for (const name of ['firefox', 'chromium']) {
    const bytes = await extensionArchive(origin, name);
    const entries = unpack(bytes);
    const manifest = JSON.parse(entries.get('manifest.json'));
    assert.deepEqual(manifest.permissions, ['activeTab', 'storage', 'scripting']);
    assert.deepEqual(manifest.host_permissions, ['https://automod.example/*']);
    assert.equal(manifest.content_scripts, undefined);
    assert.deepEqual(manifest.optional_host_permissions, ['https://bsky.app/*']);
    assert.equal(manifest.web_accessible_resources, undefined);
    assert.deepEqual(manifest.background, name === 'firefox' ?
      { scripts: ['background.js'] } : { service_worker: 'background.js' });
    for (const file of ['background.js', 'inline.js']) {
      const code = entries.get(file).toString();
      assert.doesNotMatch(code, /fetch\(|automod.example/);
      if (file === 'inline.js') assert.doesNotMatch(code, /storage\.|indexedDB|deviceStorage/);
      else assert.match(code, /TRUSTED_CONTEXTS/);
      assert.match(code, /function blueskyContext/);
    }
    assert.equal(!!manifest.browser_specific_settings, name === 'firefox');
    assert.ok(entries.has(manifest.action.default_popup));
    assert.ok(entries.get('config.js').toString().includes(origin));
    assert.ok(entries.has('badges.js'));
    assert.ok(entries.has('badges.css'));
    assert.ok(entries.has('storage.js'));
    assert.deepEqual(entries.get('LICENSE'), await readFile(new URL('../LICENSE', import.meta.url)));
    assert.match(entries.get('NOTICE.txt').toString(), /AGPL-3\.0-only/);
    assert.equal(entries.size, 14);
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

test('inline registration follows site permission and accepts only local top-frame requests', async () => {
  const { runInNewContext } = await import('node:vm');
  const files = unpack(await extensionArchive('https://automod.example', 'firefox'));
  const listeners = {};
  const hook = key => ({ addListener(handler) { listeners[key] = handler; } });
  let granted = false;
  const scripts = [], injections = [], removals = [], panels = [];
  const site = 'https://bsky.app/*';
  const levels = [];
  const browser = {
    storage: { local: { async setAccessLevel({ accessLevel }) { levels.push(accessLevel); } } },
    permissions: {
      contains: async ({ origins }) => granted && origins.length === 1 && origins[0] === site,
      onAdded: hook('added'), onRemoved: hook('removed'),
    },
    runtime: { id: 'device', getURL: path => 'moz-extension://device/' + path,
      onMessage: hook('request'), onInstalled: hook('install'), onStartup: hook('startup') },
    scripting: {
      getRegisteredContentScripts: async () => scripts,
      registerContentScripts: async items => scripts.push(...items),
      unregisterContentScripts: async () => scripts.pop(),
      executeScript: async opts => injections.push(opts),
    },
    tabs: { query: async () => [{ id: 8 }], sendMessage: async (id, msg) => removals.push([id, msg.type]) },
    windows: { create: async ({ url }) => panels.push(url) },
  };
  runInNewContext(files.get('background.js').toString(), { browser, URL, URLSearchParams, console });
  await listeners.install();
  assert.deepEqual(levels, ['TRUSTED_CONTEXTS']);
  assert.equal(scripts.length, 0);
  assert.equal(injections.length, 0);
  const sender = { id: 'device', url: 'https://bsky.app/', frameId: 0, tab: { id: 8 } };
  const msg = { type: 'automod-open', href: 'https://bsky.app/profile/a.example?private=1#x' };
  const open = (params = {}, from = {}) => new Promise(resolve =>
    listeners.request({ ...msg, ...params }, { ...sender, ...from }, resolve));
  assert.equal(await open(), false);
  granted = true;
  listeners.added({ origins: [site] });
  await listeners.startup();
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].matches.join(','), site);
  assert.equal(injections[0].files[0], 'inline.js');
  assert.equal(injections[0].target.tabId, 8);
  assert.equal(await open({}, { frameId: 1 }), false);
  assert.equal(await open({}, { url: 'https://bsky.app.example/' }), false);
  assert.equal(await open({ href: 'https://example.com/profile/b.test' }), false);
  assert.equal(await open({ preview: true }), false);
  assert.equal(await open({ preview: 'list' }), false);
  assert.equal(panels.length, 0);
  assert.equal(await open(), true);
  assert.equal(panels[0], 'moz-extension://device/popup.html#target=https%3A%2F%2Fbsky.app%2Fprofile%2Fa.example');
  assert.equal(await open({ href: 'https://bsky.app/profile/a.example/post/key?private=1#x', preview: 'list' }), true);
  assert.equal(panels[1], 'moz-extension://device/popup.html#target=https%3A%2F%2Fbsky.app%2Fprofile%2Fa.example%2Fpost%2Fkey&preview=list');
  granted = false;
  listeners.removed({ origins: [site] });
  await listeners.startup();
  assert.equal(scripts.length, 0);
  assert.deepEqual(removals, [[8, 'automod-remove']]);
  assert.equal(await open(), false);
});
