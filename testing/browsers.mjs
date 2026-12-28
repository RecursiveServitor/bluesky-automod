// Run separately with npm run test:browsers. Exercise the hosted dashboard
// and the actual files downloaded from its per-browser package endpoint.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, firefox } from 'playwright';
import { createHostedApp } from '../hosted/app.mjs';
import { openStore } from '../hosted/store.mjs';
import { unpack } from './archive.mjs';
import { alice, target, mockOAuth } from './mock-oauth.mjs';

async function host(t) {
  const directory = await mkdtemp(join(tmpdir(), 'automod-browser-'));
  const store = openStore(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert, '-days', '1'], { stdio: 'ignore' });
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'https://127.0.0.1:' + server.address().port;
  const oauth = mockOAuth(store);
  const authorize = oauth.authorize;
  oauth.authorize = async (...args) => new URL('/oauth/callback' + (await authorize(...args)).search, origin);
  const app = createHostedApp({ origin, store, oauth, findAccount: async did => did });
  const streams = new Set();
  let connections = 0;
  let polls = 0;
  server.on('request', (request, response) => {
    if (request.url === '/api/events') {
      streams.add(response);
      connections++;
      response.once('close', () => streams.delete(response));
    }
    if (request.url === '/api/progress') polls++;
    return app.web(request, response);
  });
  t.after(() => app.closeEvents());
  await app.admin({ did: alice, args: ['invite'] });
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.pathname.endsWith('.getProfiles'));
    return Response.json({ profiles: [] });
  });
  return { origin, repo: oauth.repositories.get(alice), streams,
    connections: () => connections, polls: () => polls };
}

// Run the packaged popup in a separate, cookie-free profile. Supply only the
// WebExtension APIs that normally require a toolbar click and installed add-on.
async function openPopup(browser, page, origin, name) {
  const zip = await page.request.get(origin + '/api/extension/' + name + '.zip');
  assert.equal(zip.status(), 200);
  const files = unpack(await zip.body());
  const manifest = JSON.parse(files.get('manifest.json'));
  const popup = await browser.newPage({ ignoreHTTPSErrors: true });
  const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png' };
  await popup.route(origin + '/popup/*', route => {
    const file = new URL(route.request().url()).pathname.split('/').pop();
    return route.fulfill({ contentType: types[file.split('.').pop()], body: files.get(file) });
  });
  await popup.addInitScript(({ name, target }) => {
    const local = {
      async get(key) { return { [key]: JSON.parse(localStorage.getItem(key)) }; },
      async set(values) { for (const [k, v] of Object.entries(values)) localStorage.setItem(k, JSON.stringify(v)); },
      async remove(key) { localStorage.removeItem(key); },
    };
    const tabs = { async query() { return [{ url: 'https://bsky.app/profile/' + target }]; } };
    const api = name === 'firefox' ? (window.browser = {}) : (window.chrome ??= {});
    Object.assign(api, { storage: { local }, tabs });
  }, { name, target });
  await popup.goto(origin + '/popup/' + manifest.action.default_popup);
  return popup;
}

for (const engine of [chromium, firefox]) {
  const name = engine.name();
  test(name + ' dashboard, pairing, block, release, history and mobile layout', { timeout: 60000 }, async t => {
    const { origin, repo } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(6000);
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.click('#connect');
    await page.locator('#disconnect').waitFor();
    await page.click('#add-rule');
    await page.fill('.rule-name', 'Quiet threads');
    await page.fill('.subjects', 'did:plc:newsubject');
    await page.click('#preview');
    await page.locator('#result-rows').getByText('Would block').waitFor();
    await page.click('#close-result');
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();
    await page.reload();
    await page.locator('.rule-name').waitFor();
    assert.equal(await page.inputValue('.rule-name'), 'Quiet threads');
    await page.click('#extension summary');
    await page.fill('#device-label', 'Test browser');
    await page.selectOption('#device-scope', 'manage');
    const pairing = page.waitForResponse(response => response.url().endsWith('/api/extension/devices') &&
      response.request().method() === 'POST');
    await page.click('#pair-browser button');
    assert.equal((await pairing).status(), 200, 'pairing request failed');
    await page.locator('#pair-secret').waitFor();
    const popup = await openPopup(browser, page, origin, name);
    popup.on('pageerror', error => errors.push(error.message));
    popup.setDefaultTimeout(6000);
    await popup.fill('#code', await page.textContent('#pair-code'));
    await popup.click('#pair button');
    const action = label => popup.locator('#context').getByRole('button', { name: label, exact: true }).click();
    await action('Block');
    await popup.click('#no');
    assert.equal(repo.records.size, 0);
    await action('Block');
    await popup.click('#yes');
    await popup.getByText('Blocked by automod').waitFor();
    assert.deepEqual([...repo.records.values()].map(row => row.value.subject), [target]);
    await popup.reload();
    await action('Release');
    await popup.click('#yes');
    await popup.getByText('On hold', { exact: true }).waitFor();
    assert.equal(repo.records.size, 0, 'Release must delete the block');
    await popup.click('#disconnect');
    await popup.click('#yes');
    await popup.locator('#pair').waitFor();
    await page.reload();
    await page.click('#history-tab');
    await page.locator('#tracked').getByText('On hold').waitFor();
    await page.locator('#tracked').getByRole('button', { name: 'Clear hold' }).click();
    await page.locator('#notice').getByText('Hold cleared.').waitFor();
    await page.click('#pause');
    await page.getByText('Automation paused.', { exact: true }).waitFor();
    await page.setViewportSize({ width: 375, height: 812 });
    for (const tab of ['history', 'rules']) {
      await page.click('#' + tab + '-tab');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), tab + ' overflows');
    }
    assert.deepEqual(errors, []);
  });
}

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' reconnects live progress across reload, missed completion and unsaved edits', { timeout: 45000 }, async t => {
    const { origin, repo, streams, connections, polls } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('response', res => { if (res.status() === 409) errors.push('Conflict on ' + res.url()); });
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.click('#connect');
    await page.locator('#disconnect').waitFor();
    await page.click('#add-rule');
    await page.fill('.rule-name', 'Test');
    await page.fill('.subjects', 'did:plc:a\ndid:plc:b\ndid:plc:c');
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();

    const second = Promise.withResolvers(), third = Promise.withResolvers();
    repo.beforeWrite = async () => {
      if (repo.records.size === 1) await second.promise;
      if (repo.records.size === 2) await third.promise;
    };
    const label = text => page.locator('#last-run').filter({ hasText: text }).waitFor();
    try {
      await page.click('#apply');
      await label('1 of 3 blocked');
      assert.ok(await page.isDisabled('#apply'));
      await page.reload();
      await label('1 of 3 blocked');
      assert.equal(await page.locator('progress').getAttribute('max'), '3');
      await page.click('#history-tab');
      await page.locator('#tracked').getByText('Tool-owned').first().waitFor();
      second.resolve();
      await label('2 of 3 blocked');
      await page.locator('#tracked').getByText('Tool-owned').nth(1).waitFor();
      assert.equal(await page.locator('progress').getAttribute('value'), '2');
      await page.click('#rules-tab');
      await page.fill('.rule-name', 'Unsaved change');
      assert.equal(streams.size, 1);
      const before = connections();
      for (const stream of streams) stream.end();
      await page.locator('#progress-warning').waitFor();
      third.resolve();
      await label('complete · 3 blocked');
      assert.ok(connections() > before);
      assert.equal(polls(), 0);
      assert.ok(await page.isHidden('#progress-warning'));
      assert.equal(await page.inputValue('.rule-name'), 'Unsaved change');
      assert.ok(await page.isHidden('#run-progress'));
      assert.ok(await page.isEnabled('#apply'));
      assert.equal(repo.records.size, 3);
      assert.deepEqual(errors, []);
    } finally {
      second.resolve();
      third.resolve();
    }
  });
}
