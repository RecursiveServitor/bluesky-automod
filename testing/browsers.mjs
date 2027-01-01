// Run separately with npm run test:browsers. Exercise the hosted dashboard
// and the actual files downloaded from its per-browser package endpoint.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, firefox } from 'playwright';
import { createHostedApp } from '../hosted/app.mjs';
import { openStore } from '../hosted/store.mjs';
import { unpack } from './archive.mjs';
import { extensionArchive } from '../extension/build.mjs';
import { alice, bob, target, mockOAuth } from './mock-oauth.mjs';

async function host(t, { importedMembers = ['did:plc:imported'], readLikes } = {}) {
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
  const safeFetch = oauth.safeFetch;
  oauth.safeFetch = url => url.pathname.endsWith('.getList') ? fetch(url) : safeFetch(url);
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
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname.endsWith('.getList')) {
      const uri = 'at://' + target + '/app.bsky.graph.list/source';
      assert.equal(url.searchParams.get('list'), uri);
      return Response.json({ list: { name: 'Source', uri, creator: { did: target }, cid: 'v1',
        purpose: 'app.bsky.graph.defs#modlist' }, items: [
        ...importedMembers.map((did, i) => ({ uri: 'at://' + target + '/app.bsky.graph.listitem/' + i, subject: { did } })),
      ] });
    }
    if (url.pathname.endsWith('.getLikes')) {
      if (readLikes) return readLikes(url, init);
      assert.equal(url.searchParams.get('uri'), 'at://' + target + '/app.bsky.feed.post/liked');
      return Response.json({ likes: [{ actor: { did: 'did:plc:liker' } }] });
    }
    assert.ok(url.pathname.endsWith('.getProfiles'));
    return Response.json({ profiles: [] });
  });
  return { origin, app, repo: oauth.repositories.get(alice), streams,
    connections: () => connections, polls: () => polls };
}

// Run the packaged popup in a separate, cookie-free profile. Supply only the
// WebExtension APIs that normally require a toolbar click and installed add-on.
async function openPopup(browser, page, origin, name, suffix = '') {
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
  await popup.addInitScript(({ name, target, suffix }) => {
    const local = {
      async get(key) { return { [key]: JSON.parse(localStorage.getItem(key)) }; },
      async set(values) { for (const [k, v] of Object.entries(values)) localStorage.setItem(k, JSON.stringify(v)); },
      async remove(key) { localStorage.removeItem(key); },
    };
    const tabs = {
      async query() { return [{ url: 'https://bsky.app/profile/' + target + suffix }]; },
      async create({ url }) { window.lastTabURL = url; },
    };
    const api = name === 'firefox' ? (window.browser = {}) : (window.chrome ??= {});
    let granted = false;
    const permissions = {
      contains: async () => granted,
      request: async opts => (granted = opts.origins.join() === 'https://bsky.app/*'),
      remove: async () => { granted = false; return true; },
    };
    Object.assign(api, { storage: { local }, tabs, permissions });
  }, { name, target, suffix });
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
    await page.getByText('Blocks enabled', { exact: true }).waitFor();
    await page.click('#add-rule');
    await page.fill('.rule-name', 'Quiet threads');
    await page.fill('.subjects', 'did:plc:newsubject');
    await page.click('#preview');
    await page.locator('#result-rows').getByText('Public block').waitFor();
    await page.click('#close-result');
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();
    await page.reload();
    await page.locator('#rules-list summary').waitFor();
    assert.equal(await page.inputValue('.rule-name'), 'Quiet threads');
    await page.click('#settings-tab');
    await page.click('#enable-mutes');
    await page.getByText('Blocks and mutes enabled', { exact: true }).waitFor();
    await page.click('#settings-tab');
    await page.getByText('Private muting enabled', { exact: true }).waitFor();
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
    await popup.locator('#preferences summary').click();
    await popup.locator('#inline').waitFor();
    assert.equal(await popup.isChecked('#inline'), false);
    await popup.check('#inline');
    await popup.getByText('Inline controls enabled.').waitFor();
    await popup.uncheck('#inline');
    await popup.getByText('Inline controls disabled.').waitFor();
    await popup.fill('#code', await page.textContent('#pair-code'));
    await popup.click('#pair button');
    const action = label => popup.locator('#context').getByRole('button', { name: label, exact: true }).click();
    await page.click('#manage-devices');
    await page.locator('#browsers').getByText(/This session/).waitFor();
    await page.locator('#devices').getByText(/Paired/).waitFor();
    assert.equal(await popup.evaluate(() => localStorage.getItem('device')), null);
    await action('Mute reposts');
    await popup.click('#yes');
    await popup.locator('.mute-status').filter({ hasText: 'Managed by Automod' }).waitFor();
    assert.equal(await popup.locator('.mute-status [data-action]').getAttribute('data-action'), 'mute-reposts');
    assert.equal(repo.mutes.get(target), 1);
    await action('Restore previous mute');
    await popup.click('#yes');
    await popup.locator('.mute-status').filter({ hasText: 'On hold' }).waitFor();
    assert.equal(repo.mutes.size, 0);
    await action('Clear mute hold');
    await popup.click('#yes');
    await popup.locator('.mute-status').filter({ hasText: 'On hold' }).waitFor({ state: 'hidden' });
    await action('Block');
    assert.ok((await popup.textContent('#acting')).includes(alice));
    assert.ok((await popup.textContent('#question')).includes(target));
    await popup.click('#no');
    assert.equal(repo.records.size, 0);
    await action('Block');
    await popup.click('#yes');
    await popup.getByText('Managed by Automod').waitFor();
    assert.deepEqual([...repo.records.values()].map(row => row.value.subject), [target]);
    await popup.reload();
    await action('Unblock and hold');
    await popup.click('#yes');
    await popup.getByText('Block on hold', { exact: true }).waitFor();
    assert.equal(repo.records.size, 0, 'Release must delete the block');
    await popup.click('#disconnect');
    await popup.click('#yes');
    await popup.locator('#pair').waitFor();
    await page.reload();
    await page.click('#history-tab');
    await page.locator('#tracked').getByText('Block on hold').waitFor();
    await page.locator('#tracked').getByRole('button', { name: 'Clear hold' }).click();
    await page.locator('#notice').getByText('Hold cleared.').waitFor();
    await page.click('#pause');
    await page.locator('#schedule.paused').waitFor();
    // An unrelated pause must not clear the user's previous confirmation.
    assert.equal(await page.textContent('#notice'), 'Hold cleared.');
    await page.click('#dismiss');
    assert.equal(await page.isVisible('#feedback'), false);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.click('#settings-tab');
    await page.click('#submission-settings summary');
    await page.locator('#rotate-submission-token').waitFor();
    await page.uncheck('#token-actions [value="block"]');
    await page.click('#rotate-submission-token');
    await page.locator('#submission-secret').waitFor();
    await page.click('#submission-settings summary');
    await page.click('#submission-settings summary');
    await page.locator('#rotate-submission-token').waitFor();
    assert.equal(await page.isChecked('#token-actions [value="block"]'), false);
    assert.equal(await page.textContent('#submission-token-value'), '');
    await page.click('#sessions summary');
    await page.locator('#browsers').getByText(/This session/).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'settings overflow');
    for (const tab of ['history', 'rules']) {
      await page.click('#' + tab + '-tab');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), tab + ' overflows');
    }
    assert.deepEqual(errors, []);
  });
}

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' reviews a private list, runs a mute once, releases it and imports quote mutes', async t => {
    const { origin, repo, app } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(5000);
    const admin = (...args) => app.admin({ did: alice, args });
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.click('#settings-tab');
    await page.click('#enable-mutes');
    await page.getByText('Blocks and mutes enabled', { exact: true }).waitFor();
    await page.fill('#list-name', 'Quiet');
    await page.click('#new-list button');
    await page.selectOption('.list-action', 'mute-reposts');
    await page.click('#add-rule');
    await page.fill('.rule-name', 'Only originals');
    await page.fill('.subjects', target);
    await page.selectOption('.rule-list-name', 'Quiet');
    assert.equal(await page.textContent('.rule-moderation'), 'Mute reposts');
    await page.selectOption('.rule-action', 'mute');
    await page.click('#preview');
    await page.locator('#result-rows').getByText('Mute', { exact: true }).waitFor();
    assert.match(await page.textContent('#once-top'), /Mute once · 1 account/);
    assert.equal(await page.isVisible('#once'), false);
    await page.click('#once-top');
    await page.getByText(/Batch queued/).waitFor();
    await admin('recover');
    assert.equal(repo.mutes.get(target), 7);
    await page.click('#history-tab');
    await page.click('#refresh-history');
    await page.getByRole('button', { name: 'Restore previous mute', exact: true }).click();
    await page.getByText('Previous mute setting restored.').waitFor();
    assert.equal(repo.mutes.size, 0);
    await page.click('#rules-tab');
    await page.selectOption('.rule-action', '');
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();
    assert.equal((await admin('rules', 'show'))[0].lists[0].action, 'mute-reposts');
    await page.click('#imports-tab');
    await page.fill('#import-links', 'at://' + target + '/app.bsky.graph.list/source');
    await page.selectOption('#import-action', 'mute-quotes');
    await page.click('#preview-import');
    await page.waitForFunction(() => document.getElementById('import-estimate').textContent.includes('Mute quote posts'));
    await page.selectOption('#import-mode', 'mirror');
    await page.click('#commit-import');
    await page.getByText(/Imported 1 list/).waitFor();
    await admin('recover');
    assert.equal(repo.mutes.get('did:plc:imported'), 2);
    assert.equal(repo.records.size, 0);
  });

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
    await page.getByText('Blocks enabled', { exact: true }).waitFor();
    await page.click('#add-rule');
    await page.fill('.rule-name', 'Test');
    await page.fill('.subjects', Array.from({ length: 401 }, (_, i) => 'did:plc:a' + i).join('\n'));
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();

    const second = Promise.withResolvers(), third = Promise.withResolvers();
    repo.beforeWrite = async () => {
      if (repo.records.size === 200) await second.promise;
      if (repo.records.size === 400) await third.promise;
    };
    const label = text => page.locator('#last-run').filter({ hasText: text }).waitFor();
    try {
      await page.click('#apply');
      await label('200 of 401 blocked');
      assert.ok(await page.isDisabled('#apply'));
      await page.locator('#stop').waitFor();
      await page.reload();
      await label('200 of 401 blocked');
      await page.locator('#stop').waitFor();
      assert.equal(await page.locator('progress').getAttribute('max'), '401');
      await page.click('#history-tab');
      await page.locator('#tracked').getByText('Managed by Automod').first().waitFor();
      second.resolve();
      await label('400 of 401 blocked');
      await page.locator('#tracked').getByText('Managed by Automod').nth(1).waitFor();
      assert.equal(await page.locator('progress').getAttribute('value'), '400');
      await page.click('#rules-tab');
      await page.click('#rules-list summary');
      await page.fill('.rule-name', 'Unsaved change');
      assert.equal(streams.size, 1);
      const before = connections();
      for (const stream of streams) stream.end();
      await page.locator('#progress-warning').waitFor();
      third.resolve();
      await label('complete · 401 blocked');
      assert.ok(connections() > before);
      assert.equal(polls(), 0);
      assert.ok(await page.isHidden('#progress-warning'));
      assert.equal(await page.inputValue('.rule-name'), 'Unsaved change');
      assert.ok(await page.isHidden('#run-progress'));
      assert.ok(await page.isEnabled('#apply'));
      assert.equal(repo.records.size, 401);
      assert.deepEqual(errors, []);
    } finally {
      second.resolve();
      third.resolve();
    }
  });
}

for (const engine of [chromium, firefox]) {
  const name = engine.name();
  test(name + ' inline controls track recycled posts, replies, profiles and list navigation locally', { timeout: 30000 }, async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
    page.setDefaultTimeout(5000);
    const errors = [], requests = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      requests.push(route.request().url());
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' });
    });
    const base = 'https://bsky.app/profile/a-by-b.test';
    const root = base + '/post/root';
    await page.goto(root + '?secret=1#private');
    await page.evaluate(() => {
      window.sent = [];
      window.browser = { runtime: {
        onMessage: { addListener(f) { window.revoke = f; }, removeListener() {} },
        async sendMessage(message) { window.sent.push(message); return true; },
      } };
    });
    const files = unpack(await extensionArchive('https://automod.example', name));
    const inject = () => page.addScriptTag({ content: files.get('inline.js').toString() });
    await inject();
    await inject();
    const menu = '<div><button data-testid="postDropdownBtn">More</button></div>';
    const quote = '<div role="link"><a aria-label="quoted date" href="' + base + '/post/quote">date</a></div>';
    const stamp = '<a aria-label="date" href="' + base + '/post/reply?q=secret#x">date</a>';
    await page.locator('body').evaluate((body, html) => { body.innerHTML = html; },
      '<div data-testid="postThreadScreen"><div data-testid="postThreadItem-by-a-by-b.test">' + quote + menu + '</div>' +
      '<div role="link" data-testid="postThreadItem-by-a-by-b.test">' + quote + stamp + menu + '</div>' +
      '<div role="link" data-testid="feedItem-by-a-by-b.test">' + quote + menu + '</div></div>');
    const shields = page.getByRole('button', { name: 'Post · Bluesky automod' });
    await shields.nth(1).waitFor();
    assert.equal(await shields.count(), 2, 'skip a row with only a quote');
    await page.mouse.wheel(0, 100);
    await shields.first().evaluate(button => button.click());
    const sent = () => page.evaluate(() => window.sent);
    assert.deepEqual(await sent(), []);
    assert.equal(requests.length, 1);
    const preview = page.getByRole('button', { name: 'Preview likers' });
    assert.match(await shields.first().getAttribute('aria-label'), /a-by-b.test/);
    await page.evaluate(() => { document.body.style.height = '2000px'; document.body.style.paddingTop = '200px'; });
    await shields.first().focus();
    await page.keyboard.press('Enter');
    await preview.waitFor();
    await page.keyboard.press('Escape');
    await preview.waitFor({ state: 'hidden' });
    await shields.first().click();
    await preview.waitFor();
    await page.evaluate(() => window.scrollBy(0, 100));
    await preview.waitFor({ state: 'hidden' });
    await shields.first().click();
    await preview.waitFor();
    await page.setViewportSize({ width: 390, height: 790 });
    await preview.waitFor({ state: 'hidden' });
    await shields.first().click();
    await preview.click();
    await shields.nth(1).click();
    await preview.click();
    await shields.nth(1).click();
    await page.locator('a[aria-label=date]').evaluate(a => { a.href = '/profile/a-by-b.test/post/reused'; });
    await preview.click();
    assert.equal((await sent()).length, 2, 'stale open menu cannot target a recycled row');
    await shields.nth(1).click();
    await preview.click();
    await shields.nth(1).click();
    await page.getByRole('button', { name: 'Add likers to list' }).click();
    await shields.nth(1).click();
    await page.getByRole('button', { name: 'Manage author' }).click();
    const navigate = (url, html) => page.evaluate(({ url, html }) => {
      history.pushState({}, '', url);
      document.body.innerHTML = html;
    }, { url, html });
    await navigate(base, '<div><button data-testid="profileHeaderDropdownBtn">More</button></div>');
    await page.getByRole('button', { name: 'Profile · Bluesky automod' }).click();
    await navigate(base + '/lists/key?ignored=1', '<div data-testid="profileListScreen"><div>' +
      '<button data-testid="moreOptionsBtn">More</button></div></div>');
    await page.getByRole('button', { name: 'List · Bluesky automod' }).click();
    const open = (href, preview = false) => ({ type: 'automod-open', href, preview });
    assert.deepEqual(await sent(), [open(root, true), open(base + '/post/reply', true),
      open(base + '/post/reused', true), open(base + '/post/reused', 'list'),
      open(base), open(base), open(base + '/lists/key')]);
    await page.evaluate(() => window.revoke({ type: 'automod-remove' }));
    assert.equal(await page.locator('[data-automod-control]').count(), 0);
    assert.equal(requests.length, 1);
    assert.deepEqual(errors, []);
  });
}

test('installed Chromium extension opens a private panel and saves a named rule from the feed', { timeout: 45000 }, async t => {
  const { origin, app, repo } = await host(t);
  const dir = await mkdtemp(join(tmpdir(), 'automod-unpacked-'));
  const files = unpack(await extensionArchive(origin, 'chromium'));
  // Pre-grant the optional origin only in this temporary profile. Headless
  // Chromium cannot click its native site-permission prompt.
  const manifest = JSON.parse(files.get('manifest.json'));
  manifest.host_permissions.push(...manifest.optional_host_permissions);
  delete manifest.optional_host_permissions;
  files.set('manifest.json', JSON.stringify(manifest));
  for (const [file, contents] of files) await writeFile(join(dir, file), contents);
  const ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, ignoreHTTPSErrors: true,
    args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
  });
  t.after(async () => { await ctx.close(); await rm(dir, { recursive: true, force: true }); });
  ctx.setDefaultTimeout(7500);
  const worker = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
  const dash = await ctx.newPage();
  await dash.goto(origin);
  await dash.fill('#account', alice);
  await dash.click('#sign-in');
  await dash.click('#settings-tab');
  await dash.click('#enable-mutes');
  await dash.getByText('Blocks and mutes enabled', { exact: true }).waitFor();
  const admin = (...args) => app.admin({ did: alice, args });
  await app.admin({ did: alice, args: ['rules', 'activate', '-'], draft: { lists: [{ name: 'Private group' }], rules: [] } });
  const [pair] = await admin('extension', 'pair', 'manage', 'Inline browser');
  const popup = await ctx.newPage();
  await popup.goto(new URL('popup.html', worker.url()).href);
  await popup.fill('#code', pair.code);
  await popup.click('#pair button');
  await popup.locator('#connected').waitFor();
  const feed = await ctx.newPage();
  await feed.route('https://bsky.app/**', route => route.fulfill({ contentType: 'text/html',
    body: '<div role="link" data-testid="feedItem-by-' + target + '">' +
      '<a href="/profile/' + target + '/post/liked" aria-label="date">date</a>' +
      '<div><button data-testid="postDropdownBtn">More</button></div></div>' }));
  await feed.goto('https://bsky.app/');
  const shield = feed.getByRole('button', { name: 'Post · Bluesky automod' });
  await shield.click();
  const next = ctx.waitForEvent('page');
  await feed.getByRole('button', { name: 'Add likers to list' }).click();
  const panel = await next;
  await panel.getByText('1 proposed block', { exact: true }).waitFor();
  await panel.getByLabel('Private list').and(panel.locator(':focus')).waitFor();
  assert.equal((await admin('rules', 'show'))[0].rules.length, 0);
  // Expire the unapproved preview from another dashboard, then retry in place.
  await app.admin({ did: alice, args: ['rules', 'activate', '-'], draft: {
    lists: [{ name: 'Private group' }], allow: ['did:plc:elsewhere'], rules: [],
  } });
  await panel.getByText('Block once').click();
  await panel.click('#yes');
  await panel.getByText(/That preview is no longer available/).waitFor();
  await panel.getByRole('button', { name: 'Preview likers' }).click();
  await panel.getByText('1 proposed block', { exact: true }).waitFor();
  assert.ok(panel.url().startsWith(new URL('popup.html', worker.url()).href));
  assert.equal(await feed.evaluate(() => document.body.innerText.includes('Private group')), false);
  await panel.getByLabel('Action', { exact: true }).selectOption('mute-quotes');
  await panel.getByText('1 proposed mute', { exact: true }).waitFor();
  await panel.getByLabel('Private list').selectOption('Private group');
  await panel.getByLabel('Recurring rule name').fill('From the feed');
  const addLikers = panel.getByRole('button', { name: 'Add likers to list' });
  await addLikers.click();
  assert.ok((await panel.textContent('#acting')).includes(alice));
  assert.match(await panel.textContent('#question'), /From the feed.*Private group.*liked/);
  assert.ok((await panel.getAttribute('#source-post', 'href')).endsWith('/post/liked'));
  await panel.keyboard.press('Escape');
  await panel.locator('#confirm').waitFor({ state: 'hidden' });
  await panel.waitForFunction(() => document.activeElement.textContent === 'Add likers to list');
  await addLikers.click();
  await panel.click('#yes');
  await panel.getByText(/Saved. Changes/).waitFor();
  const [policy] = await admin('rules', 'show');
  assert.equal(policy.rules[0].list, 'Private group');
  assert.equal(policy.rules[0].name, 'From the feed');
  assert.equal(policy.rules[0].action, 'mute-quotes');
  assert.deepEqual(policy.rules[0].likesOf, ['at://' + target + '/app.bsky.feed.post/liked']);
  assert.equal(repo.records.size, 0);
  await panel.close();
  await shield.click();
  const author = ctx.waitForEvent('page');
  await feed.getByRole('button', { name: 'Manage author' }).click();
  const profile = await author;
  await profile.getByRole('button', { name: 'Add to list' }).click();
  await profile.click('#yes');
  await profile.getByText(/Saved. Changes/).waitFor();
  assert.deepEqual((await admin('rules', 'show'))[0].lists[0].subjects, [target]);
});

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' toolbar offers the same private-list shortcut on a post', async t => {
    const { origin, app } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(5000);
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.locator('#rules-tab').waitFor();
    const admin = (...args) => app.admin({ did: alice, args });
    const [pair] = await admin('extension', 'pair', 'manage', 'Toolbar browser');
    const popup = await openPopup(browser, page, origin, engine.name(), '/post/liked');
    popup.setDefaultTimeout(5000);
    await popup.fill('#code', pair.code);
    await popup.click('#pair button');
    const addLikers = popup.getByRole('button', { name: 'Add likers to list' });
    await addLikers.click();
    const createList = popup.getByRole('button', { name: 'Create a private list in the dashboard' });
    await createList.and(popup.locator(':focus')).waitFor();
    await createList.click();
    assert.match(await popup.evaluate(() => window.lastTabURL), /#view=rules/);
    await app.admin({ did: alice, args: ['rules', 'activate', '-'], draft: {
      lists: [{ name: 'Private group' }], rules: [],
    } });
    await popup.reload();
    await addLikers.click();
    const list = popup.getByLabel('Private list');
    await list.and(popup.locator(':focus')).waitFor();
    await list.selectOption('Private group');
    await addLikers.click();
    await popup.getByRole('button', { name: 'Save and activate' }).click();
    await popup.getByText(/Saved. Changes/).waitFor();
    const [policy] = await admin('rules', 'show');
    assert.equal(policy.rules[0].list, 'Private group');
    assert.deepEqual(policy.rules[0].likesOf, ['at://' + target + '/app.bsky.feed.post/liked']);
    assert.deepEqual(policy.lists[0].subjects, []);
  });
}

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' keeps edits through authorization, pages a large preview and preserves live history focus', { timeout: 45000 }, async t => {
    const { app, origin } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 375, height: 812 }, ignoreHTTPSErrors: true });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const admin = (...args) => app.admin({ did: alice, args });
    const checkVisible = async selector => {
      const box = await page.locator(selector).boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= page.viewportSize().height, selector + ' out of view');
    };
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.click('#from-post');
    assert.equal(await page.evaluate(() => document.activeElement.className), 'posts');
    await page.fill('.posts', 'at://' + target + '/app.bsky.feed.post/liked');
    await page.fill('.rule-name', 'Unsaved rule');
    await page.click('#connect');
    await page.getByText('Your unsaved edits were restored.', { exact: false }).waitFor();
    assert.equal(await page.inputValue('.rule-name'), 'Unsaved rule');
    assert.equal(await page.inputValue('.posts'), 'at://' + target + '/app.bsky.feed.post/liked');
    assert.equal((await admin('rules', 'show'))[0].rules.length, 0);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('automod-grant-editor')), null);
    await page.click('#add-rule');
    await page.locator('.rule-name').last().fill('Unsaved rule');
    await page.click('#activate');
    await page.locator('#rule-error').waitFor();
    await checkVisible('#rule-error');
    await checkVisible('#notice');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-invalid')), 'true');
    await page.locator('.rule-name').last().fill('Second rule');
    await page.locator('.subjects').last().fill(Array.from({ length: 199 }, (_, i) => 'did:plc:longidentifieraccountno' + i).join('\n'));
    await page.click('#preview');
    await page.locator('#once-top').waitFor();
    assert.equal(await page.locator('#result-rows tr').count(), 25);
    await checkVisible('#once-top');
    assert.match(await page.textContent('#once-top'), /200 accounts/);
    await page.locator('#preview-pages').getByText('Next').click();
    assert.match(await page.textContent('#preview-pages'), /26–50 of 200/);
    await page.click('#once-top');
    await page.locator('#view-batch').waitFor();
    await checkVisible('#notice');
    await page.locator('.rule-name').first().fill('New name');
    await page.locator('#batch-impact').waitFor();
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();
    const [history] = await admin('history', 'page');
    assert.equal(history.interruptedBatches[0].candidates.total, 200);
    await admin('rules', 'discard', history.interruptedBatches[0].previewId);
    await app.admin({ did: alice, args: ['submit', '-'], draft: { dids: [target] } });
    await page.click('#history-tab');
    const keep = page.locator('#tracked').getByRole('button', { name: 'Keep manually', exact: true });
    await keep.waitFor();
    for (const width of [320, 375, 420]) {
      await page.setViewportSize({ width, height: 812 });
      assert.ok(await page.evaluate(() => {
        const table = document.getElementById('tracked-table');
        return table.scrollWidth <= table.clientWidth && document.documentElement.scrollWidth <= innerWidth &&
          [...table.querySelectorAll('a,button')].every(e => e.getBoundingClientRect().right <= innerWidth);
      }), 'mobile history overflows at ' + width);
    }
    await keep.focus();
    await app.admin({ did: alice, args: ['submit', '-'], draft: { dids: ['did:plc:later'] } });
    await page.locator('#tracked tr').nth(1).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.closest('tr')?.dataset.key), target);
    assert.deepEqual(errors, []);
  });
}

test('authorization cancellation restores only same-account edits and keeps newer saved rules', async t => {
  const { app, origin } = await host(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  page.setDefaultTimeout(6000);
  await page.goto(origin);
  await page.fill('#account', alice);
  await page.click('#sign-in');
  await page.click('#add-rule');
  await page.fill('.rule-name', 'Earlier');
  await page.route('**/oauth/callback*', route => route.fulfill({ status: 303, headers: { location: '/?auth=failed' } }));
  await page.click('#connect');
  await page.getByText(/could not be completed.*unsaved edits were restored/).waitFor();
  assert.equal(await page.inputValue('.rule-name'), 'Earlier');
  await app.admin({ did: alice, args: ['rules', 'activate', '-'], draft: {
    rules: [{ name: 'Newer', subjects: [target] }],
  } });
  await page.click('#connect');
  await page.locator('#prior-edits').waitFor();
  assert.match(await page.inputValue('#prior-edits'), /Earlier/);
  assert.equal(await page.inputValue('.rule-name'), 'Newer');
  await page.evaluate(() => sessionStorage.setItem('automod-grant-editor',
    JSON.stringify({ account: 'did:plc:other', policy: { rules: [{ name: 'Other' }] } })));
  await page.reload();
  await page.locator('#rules-list summary').waitFor();
  assert.equal(await page.inputValue('.rule-name'), 'Newer');
  assert.equal(await page.locator('#recovered').isVisible(), false);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('automod-grant-editor')), null);
});

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' folds rules without changing previews, validation or saved policy', async t => {
    const { app, origin } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 375, height: 812 } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const rules = [
      { name: 'Quiet threads', list: 'Personal', subjects: [target] },
      { name: 'Post likes', likesOf: ['at://' + target + '/app.bsky.feed.post/liked'] },
    ];
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.locator('#add-rule').waitFor();
    await app.admin({ did: alice, args: ['rules', 'activate', '-'], draft: { lists: [{ name: 'Personal' }], rules } });
    await page.reload();
    const heads = page.locator('#rules-list summary');
    const opened = page.locator('#rules-list details[open]');
    const names = page.locator('.rule-name');
    await heads.last().waitFor();
    assert.equal(await opened.count(), 0);
    assert.deepEqual(await heads.locator('.rule-title').allTextContents(), ['Quiet threads', 'Post likes']);
    assert.deepEqual(await heads.locator('.rule-info').allTextContents(), ['Personal · 1 account', 'No list · 1 post']);
    await heads.first().press('Enter');
    assert.equal(await opened.count(), 1);
    await heads.first().press('Space');
    assert.equal(await opened.count(), 0);
    await page.getByRole('button', { name: 'Expand all' }).click();
    assert.equal(await opened.count(), 2);
    assert.equal(await page.textContent('#dirty'), '');
    await names.last().fill('Quiet threads');
    await page.locator('.rule-list-name').last().selectOption('Personal');
    await page.locator('.subjects').last().fill('did:plc:a\ndid:plc:b');
    await page.getByRole('button', { name: 'Collapse all' }).click();
    assert.equal(await opened.count(), 0);
    assert.equal(await heads.last().locator('.rule-info').textContent(), 'Personal · 2 accounts · 1 post');
    await page.click('#activate');
    await page.locator('#rule-error').waitFor();
    assert.equal(await opened.count(), 1);
    assert.ok(await names.last().evaluate(input => input === document.activeElement));
    await names.last().fill('Renamed');
    await heads.last().click();
    await page.click('#connect');
    await page.getByText(/unsaved edits were restored/).waitFor();
    assert.equal(await opened.count(), 0);
    assert.equal(await heads.last().locator('.rule-title').textContent(), 'Renamed');
    await page.click('#preview');
    await page.locator('#once-top').waitFor();
    assert.match(await page.textContent('#once-top'), /4 accounts/);
    await heads.first().click();
    assert.ok(await page.isVisible('#once-top'));
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();
    assert.equal(await opened.count(), 1);
    assert.ok(await names.first().isVisible());
    const [policy] = await app.admin({ did: alice, args: ['rules', 'show'] });
    assert.equal(policy.rules[1].name, 'Renamed');
    assert.deepEqual(policy.rules[1].subjects, ['did:plc:a', 'did:plc:b']);
    await page.click('#from-post');
    assert.equal(await opened.count(), 2);
    assert.ok(await page.locator('.posts').last().evaluate(field => field === document.activeElement));
    await names.last().fill('Extra'.repeat(35));
    await page.setViewportSize({ width: 320, height: 720 });
    await page.getByRole('button', { name: 'Collapse all' }).click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
  });
}

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' filters rule visibility without changing moderation scope', async t => {
    const { app, origin } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 375, height: 812 } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.click('#connect');
    await page.getByText('Blocks enabled', { exact: true }).waitFor();
    const rules = [
      { name: 'Thread', list: 'Personal', likesOf: ['at://' + target + '/app.bsky.feed.post/liked'] },
      { name: 'Quiet', subjects: [target] },
      { name: 'Archived', list: 'Later', subjects: ['did:plc:archived'] },
    ];
    await app.admin({ did: alice, args: ['rules', 'activate', '-'], draft: {
      lists: [{ name: 'Personal' }, { name: 'Later', enabled: false }], rules,
    } });
    await page.reload();
    await page.locator('#rule-search').waitFor();
    const visible = page.locator('#rules-list details:not([hidden])');
    const titles = () => visible.locator('.rule-title').allTextContents();
    assert.equal(await visible.locator('.disabled-list:visible').count(), 1);
    await page.locator('#list-cards summary').last().click();
    await page.locator('#list-cards .enabled').last().check();
    assert.equal(await visible.locator('.disabled-list:visible').count(), 0);
    await page.locator('#list-cards .enabled').last().uncheck();
    await page.locator('.list-editor .go-top').click();
    for (const [q, name] of [['LATER', 'Archived'], ['quiet', 'Quiet'], ['https://bsky.app/profile/handle.test/post/liked?x=1', 'Thread'], ['plc:archived', 'Archived']]) {
      await page.fill('#rule-search', q);
      assert.deepEqual(await titles(), [name]);
    }
    await page.selectOption('#rule-filter', { label: 'No list' });
    await page.getByText('No matching rules').waitFor();
    await page.fill('#rule-search', '');
    assert.deepEqual(await titles(), ['Quiet']);
    assert.equal(await page.textContent('#dirty'), '');
    await page.locator('#scope-note').waitFor();
    await page.click('#preview');
    await page.locator('#once-top').waitFor();
    assert.match(await page.textContent('#once-top'), /2 accounts/);
    await page.click('#clear-filter');
    assert.equal(await page.isVisible('#once-top'), true);
    await page.click('#close-result');
    await visible.first().locator('summary').click();
    await page.locator('.rule-name').first().fill('');
    await page.selectOption('#rule-filter', { label: 'No list' });
    await page.click('#rules-heading');
    await page.click('#lists-heading');
    await page.click('#activate');
    await page.locator('#rule-error').waitFor();
    assert.equal(await page.getAttribute('#rules-heading', 'aria-expanded'), 'true');
    assert.equal(await page.isVisible('#lists-panel'), false);
    assert.equal(await page.locator('.rule-name').first().evaluate(field => document.activeElement === field), true);
    assert.equal(await visible.count(), 3);
    await page.locator('.rule-name').first().fill('Changed');
    await page.selectOption('#rule-filter', { label: 'No list' });
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();
    const [saved] = await app.admin({ did: alice, args: ['rules', 'show'] });
    assert.deepEqual(saved.rules.map(r => r.name), ['Changed', 'Quiet', 'Archived']);
    await page.click('#from-post');
    assert.equal(await visible.count(), 4);
    assert.ok(await page.locator('.posts').last().evaluate(field => document.activeElement === field));
    for (const [width, colorScheme] of [[320, 'dark'], [375, 'light'], [768, 'light'], [1024, 'dark'], [1280, 'light']]) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 800 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'overflow at ' + width);
      const lists = await page.locator('.list-editor').boundingBox();
      const rules = await page.locator('.rule-editor').boundingBox();
      assert.ok(lists.y >= rules.y + rules.height, 'private lists follow rules at ' + width);
      assert.equal(lists.x, rules.x);
      assert.equal(lists.width, rules.width);
    }
    assert.deepEqual(errors, []);
  });
}

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' previews exactly one filtered rule and groups large mixed runs across pages', async t => {
    const { origin, repo, app } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(7500);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const admin = (...args) => app.admin({ did: alice, args });
    const accounts = Array.from({ length: 28 }, (_, i) => 'did:plc:other' + i);
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.click('#settings-tab');
    await app.admin({ did: alice, args: ['rules', 'activate', '-'], draft: {
      allow: [accounts[0]], lists: [{ name: 'Quiet', subjects: [accounts[1]], action: 'mute-quotes' }],
      rules: [
        { name: 'Selected', list: 'Quiet', subjects: [target, accounts[0]] },
        { name: 'Unrelated', subjects: accounts.slice(1) },
        { name: 'Partial', action: 'mute-reposts', subjects: ['did:plc:extra'] },
      ],
    } });
    await page.click('#enable-mutes');
    await page.getByText('Blocks and mutes enabled').waitFor();
    await page.locator('#feedback').waitFor({ state: 'hidden' });
    await page.fill('#rule-search', 'Selected');
    await page.locator('#rules-list summary:visible').click();
    assert.equal(await page.textContent('#preview'), 'Preview all 3 rules');
    const card = page.locator('#rules-list details:visible');
    assert.equal(await card.locator('.action-badge').getAttribute('data-action'), 'mute-quotes');
    await page.click('#preview');
    await page.getByText('All 3 rules and list members').waitFor();
    assert.match(await page.textContent('#result-summary'), /27 public blocks.*2 private mutes.*1 excluded/);
    await page.locator('#result-rows .precedence').getByText(/Public block overrides mutes.*Unrelated/).waitFor();
    assert.equal(await page.textContent('#bottom-summary'), await page.textContent('#result-summary'));
    await page.click('#close-result');
    await card.locator('.preview-rule').click();
    await page.getByText('Only “Selected”').waitFor();
    assert.match(await page.textContent('#result-summary'), /1 private mute.*1 excluded/);
    assert.equal(await page.locator('#result-view [data-action=block]').count(), 0);
    assert.equal(await page.locator('#result-rows [data-action=mute-quotes]').count(), 1);
    assert.equal(await page.locator('#result-rows tr').count(), 2);
    assert.equal(await page.isVisible('#once'), false);
    await page.click('#close-result');
    assert.ok(await card.locator('.preview-rule').evaluate(node => document.activeElement === node));
    await card.locator('.preview-rule').click();
    await page.getByText('Only “Selected”').waitFor();
    await page.click('#once-top');
    await page.getByText(/Batch queued/).waitFor();
    await admin('recover');
    assert.deepEqual([...repo.mutes], [[target, 2]]);
    assert.equal(repo.records.size, 0);
    assert.equal((await admin('rules', 'show'))[0].rules.length, 3);

    await admin('apply');
    await page.click('#history-tab');
    await page.click('#refresh-history');
    const summaries = page.locator('#events summary');
    await summaries.nth(1).waitFor();
    assert.equal(await summaries.count(), 2);
    assert.match(await summaries.first().textContent(), /27 blocked.*1 muted/);
    await summaries.first().click();
    const group = page.locator('#events details[open]');
    await group.locator('.run-pages').getByText('1–25 of 28').waitFor();
    assert.equal(await group.locator('.event-row').count(), 25);
    const next = group.getByText('Next', { exact: true });
    const details = request => Boolean(request.postDataJSON()?.run);
    const original = await group.locator('.event-row').allTextContents();
    const pageTwo = await holdRequest(page, 'history/page', () => next.click(), details);
    assert.deepEqual(await group.locator('.event-row').allTextContents(), original);
    assert.equal(await group.getByText('1–25 of 28').isVisible(), true);
    await pageTwo({ status: 503, json: { error: 'Detail read failed' } });
    assert.deepEqual(await group.locator('.event-row').allTextContents(), original);
    await group.getByText('Try again', { exact: true }).click();
    await group.getByText('26–28 of 28').waitFor();
    assert.equal(await group.locator('.event-row').count(), 3);
    await page.click('#refresh-history');
    await group.getByText('26–28 of 28').waitFor();
    assert.equal(await group.getByRole('button', { name: 'Undo entire run' }).count(), 1);
    await page.fill('#history-account', target);
    await page.click('#history-search button[type=submit]');
    await page.locator('#events summary').getByText('For this account').waitFor();
    assert.equal(await summaries.count(), 1);
    await summaries.first().click();
    await page.locator('#events .event-row [data-action=mute-quotes]').waitFor();
    assert.deepEqual(errors, []);
  });
}

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' settings panels load quietly and keep session failures local', { timeout: 30000 }, async t => {
    const { origin } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(6000);
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.click('#settings-tab');
    await page.locator('#feedback').waitFor({ state: 'hidden' });

    // A final visibility assertion alone misses a banner shown for one frame.
    await page.evaluate(() => {
      window.notices = [];
      const notice = document.getElementById('notice');
      new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.addedNodes) window.notices.push(node.textContent);
        }
      }).observe(notice, { childList: true });
    });
    let requests = 0;
    await page.route('**/api/sessions', route => {
      requests++;
      return route.continue();
    });
    await page.click('#extension summary');
    await page.fill('#device-label', 'Laptop');
    await page.click('#sessions summary');
    await page.locator('#browsers').getByText(/This session/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.notices), []);
    assert.equal(requests, 1, 'Only the sessions panel needs session data');

    // Hold one read open across a newer refresh. Other settings remain usable
    // and the older response must not clear the new request's error.
    const { promise: pending, resolve: hold } = Promise.withResolvers();
    await page.route('**/api/sessions', route => hold(route), { times: 1 });
    await page.click('#devices-refresh');
    const stale = await pending;
    assert.equal(await page.isEditable('#device-label'), true);
    assert.equal(await page.isEnabled('#devices-refresh'), true);
    const failure = 'Could not load sessions.';
    await page.route('**/api/sessions', route => route.fulfill({ status: 503, json: { error: failure } }), { times: 1 });
    await page.click('#devices-refresh');
    await page.locator('#sessions').getByText(failure).waitFor();
    const finished = page.waitForEvent('requestfinished', request => request === stale.request());
    await stale.fulfill({ json: { browsers: [], extensions: [] } });
    await finished;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(await page.getByText(failure).isVisible(), true);
    assert.equal(await page.locator('#browsers').getByText(/This session/).isVisible(), true);
    await page.click('#devices-refresh');
    await page.getByText(failure).waitFor({ state: 'hidden' });
    assert.equal(await page.getByText(failure).isVisible(), false);
    assert.deepEqual(await page.evaluate(() => window.notices), []);
    assert.equal(await page.inputValue('#device-label'), 'Laptop');
  });
}

// Hold only the selected browser request. SSE and independent panels keep running.
async function holdRequest(page, path, start, matches = () => true) {
  const { promise, resolve } = Promise.withResolvers();
  const url = '**/api/' + path;
  let held = false;
  const intercept = route => {
    if (held || !matches(route.request())) return route.continue();
    held = true;
    resolve(route);
  };
  await page.route(url, intercept);
  await start();
  const route = await promise;
  return async response => {
    const finished = page.waitForEvent('requestfinished', request => request === route.request());
    if (response) await route.fulfill(response);
    else await route.continue();
    await finished;
    await page.unroute(url, intercept);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  };
}

async function dashboardFixture(t, engine) {
  const { app, origin } = await host(t);
  const browser = await engine.launch();
  t.after(() => browser.close());
  const admin = (args, draft) => app.admin({ did: alice, args, draft });
  const errors = [];
  async function signIn() {
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.locator('#pause:enabled').waitFor();
    return page;
  }
  const page = await signIn();
  await admin(['rules', 'activate', '-'], {
    lists: [{ name: 'Quiet', subjects: [target] }],
    rules: [{ name: 'Example', subjects: ['did:plc:example'] }],
  });
  await page.click('#connect');
  await page.getByText('Blocks enabled', { exact: true }).waitFor();
  await page.locator('#pause:enabled').waitFor();
  t.after(() => assert.deepEqual(errors, []));
  return { page, admin, signIn, app };
}

async function watchFeedback(page) {
  await page.evaluate(() => {
    window.notices = [];
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) window.notices.push(node.textContent);
      }
    }).observe(document.getElementById('notice'), { childList: true });
  });
}

for (const engine of [chromium, firefox]) {
  const check = (name, work) => test(engine.name() + ' ' + name, { timeout: 35000 }, async t => {
    await work(await dashboardFixture(t, engine));
  });

  check('snapshots likes, renames the list and applies reviewed pruning', async ({ page, admin }) => {
    await page.click('#rules-list summary');
    await page.fill('.posts', 'at://' + target + '/app.bsky.feed.post/liked');
    await page.selectOption('.rule-list-name', 'Quiet');
    page.once('dialog', dialog => dialog.accept());
    await page.click('.snapshot-rule');
    await page.locator('.snapshot-rule').waitFor({ state: 'hidden' });
    assert.equal(await page.inputValue('.posts'), '');
    assert.match(await page.inputValue('.subjects'), /did:plc:liker/);
    await page.click('#list-cards summary');
    page.once('dialog', dialog => dialog.accept('Books'));
    await page.getByRole('button', { name: 'Rename list' }).click();
    await page.locator('#list-cards summary').getByText('Books', { exact: true }).waitFor();
    assert.equal(await page.inputValue('.rule-list-name'), 'Books');
    assert.match(await page.inputValue('.subjects'), /did:plc:liker/);
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();
    const [saved] = await admin(['rules', 'show']);
    assert.equal(saved.rules[0].list, 'Books');
    assert.deepEqual(saved.rules[0].likesOf, []);
    await admin(['submit', '-'], { dids: [target] });
    await page.click('#history-tab');
    await page.click('#preview-prune');
    page.once('dialog', dialog => dialog.accept());
    await page.click('#apply-prune');
    await page.getByText('Applied 2 reviewed changes.').waitFor();
    assert.ok((await admin(['history']))[0].events.some(item => item.did === 'did:plc:liker'));
  });

  check('post popup inherits a private mute and preserves the snapshot name during refresh', async ({ page, admin }) => {
    await page.click('#settings-tab');
    await page.click('#enable-mutes');
    await page.getByText('Blocks and mutes enabled', { exact: true }).waitFor();
    await admin(['rules', 'activate', '-'], { lists: [{ name: 'Quiet', action: 'mute-reposts' }], rules: [] });
    const [pair] = await admin(['extension', 'pair', 'manage', 'Defaults']);
    const popup = await openPopup(page.context().browser(), page, new URL(page.url()).origin, engine.name(), '/post/liked');
    popup.setDefaultTimeout(5000);
    await popup.fill('#code', pair.code);
    await popup.click('#pair button');
    const add = popup.getByRole('button', { name: 'Add likers to list' });
    await add.click();
    await popup.getByLabel('Membership').selectOption('snapshot');
    await popup.getByLabel('Snapshot rule name').fill('Current readers');
    await popup.getByLabel('Private list').selectOption('Quiet');
    await popup.getByText('1 proposed mute', { exact: true }).waitFor();
    assert.equal(await popup.getByLabel('Snapshot rule name').inputValue(), 'Current readers');
    await add.click();
    assert.match(await popup.textContent('#question'), /Mute reposts \(private\)/);
    await popup.click('#yes');
    await popup.getByText(/Saved. Changes/).waitFor();
    const [policy] = await admin(['rules', 'show']);
    assert.equal(policy.rules[0].action, undefined);
    assert.deepEqual(policy.rules[0].subjects, ['did:plc:liker']);
    assert.deepEqual(policy.rules[0].likesOf, []);
  });

  check('Go to top returns focus to the dashboard without changing editor sections', async ({ page }) => {
    const buttons = page.getByRole('button', { name: 'Go to top', exact: true });
    assert.equal(await buttons.count(), 2);
    assert.equal(await page.locator('.rule-editor .editor-heading button').count(), 1);
    await page.click('#rules-list summary');
    await page.fill('.rule-name', 'Unsaved name');
    const originalUrl = page.url();
    for (const width of [320, 1200]) {
      await page.setViewportSize({ width, height: 480 });
      for (const section of ['lists', 'allow']) {
        const heading = page.locator('#' + section + '-heading');
        const top = page.locator('.editor-heading').filter({ has: heading }).getByRole('button', { name: 'Go to top', exact: true });
        for (const expanded of [true, false]) {
          if (!expanded) await heading.click();
          await top.evaluate(node => node.scrollIntoView({ block: 'center' }));
          assert.ok(await page.evaluate(() => scrollY > 0));
          if (expanded) await top.click();
          else await top.press('Enter');
          assert.equal(await page.evaluate(() => scrollY), 0);
          assert.equal(await page.evaluate(() => document.activeElement.tagName), 'H1');
          assert.equal(await heading.getAttribute('aria-expanded'), String(expanded));
          assert.equal(await page.inputValue('.rule-name'), 'Unsaved name');
          assert.equal(page.url(), originalUrl);
        }
        await heading.click();
      }
    }
  });

  check('remembers section folds across reloads without flashing or sharing between accounts', async ({ page, app }) => {
    const ready = () => page.locator('#rules-view:not([inert])').waitFor();
    async function expectFolds(...folded) {
      await ready();
      for (const section of ['rules', 'lists', 'allow']) {
        const open = !folded.includes(section);
        assert.equal(await page.getAttribute('#' + section + '-heading', 'aria-expanded'), String(open));
        assert.equal(await page.isVisible('#' + section + '-panel'), open);
      }
      assert.equal(await page.textContent('#dirty'), '');
    }
    const changeAccount = async did => {
      await page.click('#settings-tab');
      await page.click('#sign-out');
      await page.fill('input#account', did);
      await page.click('#sign-in');
      await page.locator('#pause:enabled').waitFor();
    };

    await expectFolds();
    await page.click('#rules-heading');
    await page.locator('#allow-heading').press('Space');
    const session = await holdRequest(page, 'session', () => page.reload());
    assert.equal(await page.isVisible('#rules-panel'), false);
    assert.equal(await page.isVisible('#allow-panel'), false);
    await session();
    await expectFolds('rules', 'allow');

    await page.locator('.list-editor .go-top').click();
    await expectFolds('rules', 'allow');
    await page.click('#lists-heading');
    await page.reload();
    await expectFolds('rules', 'lists', 'allow');
    await page.click('#allow-heading');
    await page.reload();
    await expectFolds('rules', 'lists');

    await app.admin({ did: bob, args: ['invite'] });
    await changeAccount(bob);
    await expectFolds();
    await page.click('#allow-heading');
    await changeAccount(alice);
    await expectFolds('rules', 'lists');
  });

  check('automatic validation reveals do not replace saved folds and storage failures are harmless', async ({ page }) => {
    await page.click('#add-rule');
    await page.click('#rules-heading');
    await page.click('#activate');
    await page.locator('#rule-error').waitFor();
    assert.equal(await page.isVisible('#rules-panel'), true);
    await page.reload();
    await page.locator('#pause:enabled').waitFor();
    assert.equal(await page.isVisible('#rules-panel'), false);

    await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
      get() { throw new DOMException('Storage unavailable', 'SecurityError'); },
    }));
    await page.reload();
    await page.locator('#pause:enabled').waitFor();
    assert.equal(await page.isVisible('#rules-panel'), true);
    await page.click('#rules-heading');
    assert.equal(await page.isVisible('#rules-panel'), false);
    await page.click('#rules-heading');
    assert.equal(await page.isVisible('#rules-panel'), true);
    assert.equal(await page.isVisible('#feedback'), false);
    assert.equal(await page.textContent('#dirty'), '');
  });

  check('folding the allowlist preserves exclusions in previews and saves', async ({ page, admin }) => {
    const heading = page.locator('#allow-heading');
    const field = page.getByRole('textbox', { name: 'Allowlist' });
    const count = page.locator('#allow-count');
    assert.equal(await count.textContent(), '0');
    await field.fill('\n  ' + target + '\n\n');
    assert.equal(await count.textContent(), '1');
    await heading.press('Space');
    assert.equal(await heading.getAttribute('aria-expanded'), 'false');
    assert.equal(await field.isVisible(), false);
    assert.equal(await count.isVisible(), true);
    assert.equal(await page.isVisible('#rules-panel'), true);
    assert.equal(await page.isVisible('#lists-panel'), true);
    await page.click('#preview');
    await page.locator('#once-top').waitFor();
    assert.match(await page.textContent('#result-summary'), /1 excluded/);
    assert.match(await page.textContent('#once-top'), /1 account$/);
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();
    assert.equal(await heading.getAttribute('aria-expanded'), 'false');
    const [saved] = await admin(['rules', 'show']);
    assert.deepEqual(saved.allow, [target]);
    await heading.press('Enter');
    assert.equal(await field.inputValue(), target);
    assert.equal(await page.textContent('#dirty'), '');
    await page.reload();
    await field.waitFor();
    await page.locator('#pause:enabled').waitFor();
    assert.equal(await count.textContent(), '1');
    assert.equal(await field.inputValue(), target);
  });

  check('whole editor sections fold independently without losing edits or moderation scope', async ({ page, admin }) => {
    const rules = page.locator('#rules-heading');
    const lists = page.locator('#lists-heading');
    const open = async (control, expanded) => {
      assert.equal(await control.getAttribute('aria-expanded'), String(expanded));
      const id = await control.getAttribute('aria-controls');
      assert.equal(await page.isVisible('#' + id), expanded);
    };
    await page.click('#rules-list summary');
    await page.click('#list-cards summary');
    await rules.press('Space');
    await open(rules, false);
    await open(lists, true);
    assert.equal(await page.textContent('#dirty'), '');
    await page.fill('#list-cards textarea', target + '\ndid:plc:added');
    await lists.press('Enter');
    await open(lists, false);
    assert.equal(await page.isVisible('#allow'), true);
    assert.equal(await page.isVisible('#rule-count'), true);
    assert.equal(await page.isVisible('#list-count'), true);
    await rules.click();
    assert.equal(await page.isVisible('.subjects'), true);
    await page.fill('.rule-name', 'Edited rule');
    await page.fill('#rule-search', 'unrelated');
    await lists.click();
    await open(lists, true);
    assert.equal(await page.inputValue('#list-cards textarea'), target + '\ndid:plc:added');
    await page.locator('.list-editor .go-top').click();
    await open(rules, true);
    assert.equal(await page.inputValue('#rule-search'), 'unrelated');
    await rules.click();
    await lists.click();
    await page.click('#history-tab');
    await page.click('#rules-tab');
    await open(rules, false);
    await open(lists, false);
    await page.click('#preview');
    await page.locator('#once-top').waitFor();
    assert.match(await page.textContent('#once-top'), /3 accounts/);
    await page.click('#activate');
    await page.getByText('Rules saved and activated.').waitFor();
    await open(rules, false);
    await open(lists, false);
    const [saved] = await admin(['rules', 'show']);
    assert.equal(saved.rules[0].name, 'Edited rule');
    assert.deepEqual(saved.lists[0].subjects.sort(), [target, 'did:plc:added'].sort());
  });

  check('token choices survive late status, destination changes and stale errors', async ({ page }) => {
    await page.click('#settings-tab');
    const destination = '#token-list';
    const block = '#token-actions [value="block"]';
    const rotate = '#rotate-submission-token';
    const delayed = await holdRequest(page, 'submission-token', () => page.click('#submission-settings summary'));
    assert.equal(await page.isVisible(rotate), false);
    await page.uncheck(block);
    await delayed();
    await page.locator(rotate).waitFor();
    assert.equal(await page.isChecked(block), false);
    const sent = page.waitForRequest(r => r.url().endsWith('/api/submission-token') && r.method() === 'POST');
    await page.click(rotate);
    assert.deepEqual((await sent).postDataJSON().actions, ['mute', 'mute-reposts', 'mute-quotes']);
    await page.locator('#submission-secret').waitFor();

    const quiet = () => page.selectOption(destination, 'Quiet');
    const unlisted = () => page.selectOption(destination, '');
    const older = await holdRequest(page, 'submission-token?list=Quiet', quiet);
    const failed = await holdRequest(page, 'submission-token', unlisted);
    await quiet();
    await page.locator(rotate).waitFor();
    await page.uncheck(block);
    await older({ json: { configured: true, actions: ['block'] } });
    await failed({ status: 503, json: { error: 'Superseded token error' } });
    assert.equal(await page.isChecked(block), false);
    assert.equal(await page.textContent('#submission-status'), 'No submission token.');
    assert.equal(await page.textContent(rotate), 'Create token');
  });

  check('overlapping reads load imports and allow a newly rendered session revoke', async ({ page, admin, signIn }) => {
    await page.click('#imports-tab');
    await page.fill('#import-links', 'at://' + target + '/app.bsky.graph.list/source');
    await page.click('#preview-import');
    await page.uncheck('#import-enable');
    await page.click('#commit-import');
    await page.getByText(/Imported 1 list/).waitFor();
    await signIn();
    await page.reload();
    await page.locator('#pause:enabled').waitFor();
    await watchFeedback(page);
    await page.click('#history-tab');
    await page.fill('#history-account', target);
    const search = await holdRequest(page, 'history/page',
      () => page.click('#history-search button[type=submit]'), r => r.postDataJSON().account === target);
    const imports = await holdRequest(page, 'imports', () => page.click('#imports-tab'));
    assert.equal(await page.isEditable('#import-links'), true);
    assert.equal(await page.isEnabled('#pause'), true);
    await imports();
    await page.locator('#imported article').waitFor();
    await page.click('#settings-tab');
    await page.click('#sessions summary');
    const revoke = page.locator('#browsers button').nth(1);
    await revoke.waitFor();
    const revocations = [];
    page.on('request', r => {
      if (r.url().endsWith('/api/sessions') && r.method() === 'POST') revocations.push(r.postDataJSON());
    });
    assert.deepEqual(await page.evaluate(() => window.notices), []);
    const finishRevoke = await holdRequest(page, 'sessions', () => revoke.click(), r => r.method() === 'POST');
    assert.equal(await revoke.isDisabled(), true);
    // Refresh recreates these buttons while the revoke is still pending.
    const before = await revoke.elementHandle();
    await page.click('#devices-refresh');
    await before.waitForElementState('hidden');
    assert.equal(await revoke.isDisabled(), true);
    assert.equal(await page.locator('#browsers button').first().isEnabled(), true);
    await finishRevoke();
    await page.getByText('Session signed out.', { exact: true }).waitFor();
    assert.equal(revocations.length, 1);
    assert.equal(revocations[0].action, 'revoke');
    assert.equal((await admin(['sessions', 'list']))[0].browsers.length, 1);
    await search();
    assert.equal(await page.textContent('#notice'), 'Session signed out.');
    assert.equal(await page.isVisible('#settings-view'), true);
  });

  check('late previews cannot steal focus or revive an edited selection', async ({ page }) => {
    await page.click('#rules-list summary');
    const preview = await holdRequest(page, 'rules/preview', () => page.click('#preview'));
    await page.click('#settings-tab');
    await page.click('#extension summary');
    await page.fill('#device-label', 'Still typing');
    // Firefox can finish scrolling the newly focused input on its next frame.
    const scroll = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return scrollY;
    });
    await preview();
    assert.equal(await page.isVisible('#result-view'), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'device-label');
    assert.equal(await page.evaluate(() => scrollY), scroll);
    await page.click('#rules-tab');
    const one = await holdRequest(page, 'rules/preview-one', () => page.click('.preview-rule'));
    await page.fill('.subjects', 'did:plc:changed');
    await one();
    assert.equal(await page.isVisible('#result-view'), false);
    assert.equal(await page.inputValue('.subjects'), 'did:plc:changed');
    const save = await holdRequest(page, 'rules/activate', () => page.click('#activate'));
    assert.equal(await page.isDisabled('#activate'), true);
    assert.equal(await page.isEnabled('#refresh-history'), true);
    await page.fill('.rule-name', 'Later edit');
    await save();
    await page.getByText(/Newer edits are still unsaved/).waitFor();
    assert.equal(await page.inputValue('.rule-name'), 'Later edit');
    assert.equal(await page.textContent('#dirty'), 'Unsaved changes');
  });

  check('routine reads never flash feedback or lock unrelated controls', async ({ page }) => {
    await watchFeedback(page);
    for (const width of [1200, 375]) {
      await page.setViewportSize({ width, height: 812 });
      await page.click('#history-tab');
      const top = () => page.locator('#history-heading').evaluate(h => h.getBoundingClientRect().top + scrollY);
      const start = await top();
      const finish = await holdRequest(page, 'history/page', () => page.click('#refresh-history'));
      assert.ok(Math.abs(start - await top()) < 1);
      assert.equal(await page.isEditable('#history-account'), true);
      assert.equal(await page.isEnabled('#pause'), true);
      await page.click('#rules-tab');
      assert.equal(await page.isEditable('#rule-search'), true);
      assert.equal(await page.isEditable('#allow'), true);
      assert.equal(await page.isEnabled('#add-rule'), true);
      await finish();
      await page.click('#imports-tab');
      await page.locator('#imports-view:not([aria-busy])').waitFor();
    }
    await page.click('#rules-tab');
    await page.locator('#list-cards summary').first().click();
    await page.getByText('Inspect saved members').first().click();
    await page.locator('#members').waitFor();
    await page.click('#imports-tab');
    await page.fill('#import-links', 'at://' + target + '/app.bsky.graph.list/source');
    await page.click('#preview-import');
    await page.locator('#import-members').waitFor();
    const filter = await holdRequest(page, 'imports/inspect', () => page.selectOption('#import-filter', 'create'));
    await page.fill('#import-account', 'unfinished');
    await filter();
    assert.equal(await page.inputValue('#import-account'), 'unfinished');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'import-account');
    assert.deepEqual(await page.evaluate(() => window.notices), []);
    await page.click('#rules-tab');
    await page.click('#add-rule');
    await page.click('#activate');
    await page.locator('#rule-error').waitFor();
    assert.deepEqual(await page.evaluate(() => window.notices), ['Enter a rule name.']);
  });

  check('slow initial history cannot lock the editor or undo newer navigation', async ({ page }) => {
    const initial = await holdRequest(page, 'history/page', () => page.reload());
    await page.click('#rules-list summary');
    await page.fill('.rule-name', 'Already editing');
    await page.click('#history-tab');
    await page.fill('#history-account', target);
    await page.click('#history-search button[type=submit]');
    await page.locator('#history-filter').getByText(new RegExp(target)).waitFor();
    await initial({ status: 503, json: { error: 'Stale initial read' } });
    assert.equal(await page.isEnabled('#pause'), true);
    assert.equal(await page.isVisible('#feedback'), false);
    assert.equal(await page.getByText('Stale initial read', { exact: true }).count(), 0);
    assert.ok((await page.textContent('#history-filter')).includes(target));
    await page.click('#rules-tab');
    assert.equal(await page.inputValue('.rule-name'), 'Already editing');
  });

  check('history keeps errors local and ignores superseded successes and failures', async ({ page }) => {
    await page.click('#history-tab');
    const refresh = () => page.click('#refresh-history');
    const fail = { status: 503, json: { error: 'History fixture failure' } };
    const delayed = await holdRequest(page, 'history/page', refresh);
    await page.click('#rules-tab');
    await delayed(fail);
    const message = page.getByText(fail.json.error);
    assert.equal(await message.isVisible(), false);
    await page.click('#history-tab');
    await message.waitFor();
    const older = await holdRequest(page, 'history/page', refresh);
    const stale = await holdRequest(page, 'history/page', refresh);
    await page.fill('#history-account', target);
    await page.click('#history-search button[type=submit]');
    await page.locator('#history-filter').getByText(new RegExp(target)).waitFor();
    await older();
    await stale(fail);
    assert.equal(await message.isVisible(), false);
    assert.ok((await page.textContent('#history-filter')).includes(target));
    assert.equal(await page.isVisible('#feedback'), false);
  });
}

for (const engine of [chromium, firefox]) {
  test('audit: ' + engine.name() + ' keeps the extension’s selected import action and mode', async t => {
    const { origin, repo } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    context.setDefaultTimeout(5000);
    const page = await context.newPage();
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.click('#settings-tab');
    await page.click('#enable-mutes');
    await page.getByText('Blocks and mutes enabled', { exact: true }).waitFor();
    await page.click('#settings-tab');
    await page.click('#extension summary');
    await page.fill('#device-label', 'Reader');
    await page.selectOption('#device-scope', 'manage');
    await page.click('#pair-browser button');
    await page.locator('#pair-secret').waitFor();
    const popup = await openPopup(browser, page, origin, engine.name(), '/lists/source');
    popup.setDefaultTimeout(5000);
    await popup.fill('#code', await page.textContent('#pair-code'));
    await popup.click('#pair button');
    for (const [action, label] of [['block', 'Public block'], ['mute', 'Mute'],
      ['mute-reposts', 'Mute reposts'], ['mute-quotes', 'Mute quote posts']]) {
      for (const mode of ['mirror', 'snapshot']) {
        await popup.selectOption('#context select', action);
        const captureTab = popup.waitForFunction(() => window.lastTabURL);
        await popup.getByRole('button', { name: 'Review ' + mode, exact: true }).click();
        await captureTab;
        const url = await popup.evaluate(() => {
          const url = window.lastTabURL;
          window.lastTabURL = undefined;
          return url;
        });
        const params = new URLSearchParams(new URL(url).hash.slice(1));
        assert.deepEqual([params.get('mode'), params.get('moderation')], [mode, action]);
        const review = await context.newPage();
        try {
          await review.goto(url);
          await review.waitForFunction(() => document.getElementById('import-links')?.value);
          assert.deepEqual([await review.inputValue('#import-mode'), await review.inputValue('#import-action')],
            [mode, action]);
          await review.click('#preview-import');
          await review.locator('#import-members').waitFor();
          assert.equal(await review.locator('#import-estimate .action-badge').textContent(), label);
          assert.equal(repo.records.size, 0);
        } finally {
          await review.close();
        }
      }
    }
  });
}

test('audit: a concurrent allowlist edit survives the dashboard post-import refresh', async t => {
  const { origin, app } = await host(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  page.setDefaultTimeout(5000);
  const admin = (args, draft) => app.admin({ did: alice, args, draft }).then(rows => rows[0]);
  const read = () => admin(['rules', 'show']);
  await page.goto(origin);
  await page.fill('#account', alice);
  await page.click('#sign-in');
  await page.click('#imports-tab');
  await page.fill('#import-links', 'at://' + target + '/app.bsky.graph.list/source');
  await page.click('#preview-import');
  await page.locator('#import-members').waitFor();
  await page.uncheck('#import-enable');
  // Simulate a second client saving at the boundary between commit and refresh.
  await page.route('**/api/imports/snapshot', async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    const data = await read();
    assert.equal(data.lists[0].name, 'Source');
    await admin(['rules', 'activate', '-'], { ...data, allow: [target] });
    await route.fulfill({ response });
  }, { times: 1 });
  await page.click('#commit-import');
  await page.getByText(/Imported 1 list|saved rules changed|Rules have changed/i).first().waitFor();
  assert.deepEqual((await read()).allow, [target]);
  await page.click('#rules-tab');
  await page.click('#add-rule');
  await page.fill('.rule-name', 'Extra');
  await page.fill('.subjects', target);
  await page.click('#activate');
  await page.getByText(/Rules saved and activated|Rules have changed|saved rules changed/i).first().waitFor();
  assert.deepEqual((await read()).allow, [target]);
});

test('audit: an invited user can sign in to monitor an active scheduled check', { timeout: 20000 }, async t => {
  const { origin, app, repo } = await host(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  async function signIn() {
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(5000);
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    return page;
  }
  const first = await signIn();
  await first.click('#connect');
  await first.getByText('Blocks enabled', { exact: true }).waitFor();
  await app.admin({ did: alice, args: ['rules', 'activate', '-'],
    draft: { rules: [{ name: 'Books', subjects: [target] }] } });
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  repo.beforeWrite = async () => { entered.resolve(); await finish.promise; };
  const scheduled = app.tick();
  try {
    await Promise.race([entered.promise, scheduled.then(() => assert.fail('Expected a pending write'))]);
    const second = await signIn();
    await second.locator('#rules-tab:visible, #sign-in-status:visible').first().waitFor();
    assert.ok(await second.isVisible('#rules-tab'), await second.locator('#sign-in-status').allTextContents().then(messages => messages.join(' ')));
  } finally {
    finish.resolve();
    await scheduled;
  }
});

test('dashboard pages saved members and import coverage and shows additions in the prune review', async t => {
  const people = Array.from({ length: 57 }, (_, i) => 'did:plc:reader' + String(i).padStart(3, '0'));
  const { origin, app } = await host(t, { importedMembers: people });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  page.setDefaultTimeout(5000);
  const admin = (args, draft) => app.admin({ did: alice, args, draft });
  await page.goto(origin);
  await page.fill('#account', alice);
  await page.click('#sign-in');
  await page.click('#connect');
  await page.getByText('Blocks enabled', { exact: true }).waitFor();
  await admin(['rules', 'activate', '-'], { rules: [{ name: 'Old', subjects: [target] }] });
  await admin(['apply']);
  await admin(['rules', 'activate', '-'], { lists: [{ name: 'Readers', subjects: people }],
    rules: [{ name: 'New', subjects: ['did:plc:added'] }] });
  await page.reload();
  await page.locator('#list-cards summary').click();
  await page.getByRole('button', { name: 'Inspect saved members' }).click();
  await page.locator('#member-pages').getByText('1–25 of 57').waitFor();
  assert.equal(await page.locator('#member-rows > tr').count(), 25);
  await page.locator('#member-pages').getByRole('button', { name: 'Next' }).click();
  await page.locator('#member-pages').getByText('26–50 of 57').waitFor();
  assert.equal(await page.locator('#member-rows a[data-did]').first().getAttribute('data-did'), people[25]);

  await page.click('#history-tab');
  await page.click('#preview-prune');
  await page.locator('#result-title').getByText('Review additions and removals').waitFor();
  await page.locator('#result-summary').getByText('1 removal', { exact: true }).waitFor();
  await page.locator('#result-summary').getByText('58 public blocks', { exact: true }).waitFor();
  const added = page.locator('#result-rows tr').filter({ has: page.locator('a[data-did="did:plc:added"]') });
  const removed = page.locator('#result-rows tr').filter({ has: page.locator('a[data-did="' + target + '"]') });
  await added.getByText('Public block', { exact: true }).waitFor();
  const nextResults = page.locator('#preview-pages').getByRole('button', { name: 'Next' });
  await nextResults.click();
  await nextResults.click();
  await removed.waitFor();
  assert.match(await removed.textContent(), /Unblock/);

  await page.click('#imports-tab');
  await page.fill('#import-links', 'at://' + target + '/app.bsky.graph.list/source');
  await page.click('#preview-import');
  await page.locator('#import-members').waitFor();
  await page.uncheck('#import-enable');
  await page.click('#commit-import');
  await page.getByText(/Imported 1 list/).waitFor();
  await page.click('#verify-all');
  await page.locator('.coverage summary').getByText(/57 missing/).click();
  const pager = page.locator('.coverage [aria-label="Missing account pages"]');
  await pager.getByText('1–25 of 57').waitFor();
  await pager.getByRole('button', { name: 'Next' }).click();
  await pager.getByText('26–50 of 57').waitFor();
  assert.equal(await page.locator('.coverage a[data-did]').count(), 25);
});

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' undoes a partially written batch from Pending batches', async t => {
    const { origin, app, repo } = await host(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(6000);
    const admin = (args, draft) => app.admin({ did: alice, args, draft });
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.click('#connect');
    await page.getByText('Blocks enabled', { exact: true }).waitFor();
    const [preview] = await admin(['rules', 'preview', '-'], {
      rules: [{ name: 'Interrupted', subjects: Array.from({ length: 201 }, (_, i) => 'did:plc:i' + i) }],
    });
    let calls = 0;
    repo.beforeWrite = () => { if (++calls === 2) throw Error('Interrupted'); };
    await assert.rejects(admin(['rules', 'once', preview.previewId]), /Interrupted/);
    delete repo.beforeWrite;
    assert.equal(repo.records.size, 200);
    await page.reload();
    await page.click('#history-tab');
    await page.locator('#batch-list summary').click();
    let question;
    page.once('dialog', async dialog => {
      question = dialog.message();
      await dialog.accept();
    });
    await page.getByRole('button', { name: 'Undo batch', exact: true }).click();
    await page.locator('#batches').waitFor({ state: 'hidden' });
    assert.match(question, /Cancel remaining work/);
    assert.equal(repo.records.size, 0);
    assert.deepEqual((await admin(['history']))[0].interruptedBatches, []);
  });
}

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' streams scan counts, stops a blocked read and reuses the confirmed inventory', { timeout: 35000 }, async t => {
    let calls = 0, aborted = false;
    const { app, origin, repo, polls } = await host(t, { readLikes: async (url, { signal }) => {
      calls++;
      if (calls === 2) {
        assert.equal(url.searchParams.get('cursor'), 'page2');
        return new Promise((_, reject) => signal.addEventListener('abort', () => {
          aborted = true;
          reject(signal.reason);
        }, { once: true }));
      }
      return Response.json({ likes: [target, bob].map(did => ({ actor: { did } })),
        ...(calls === 1 && { cursor: 'page2' }) });
    } });
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 800 } });
    page.setDefaultTimeout(7500);
    await page.goto(origin);
    await page.fill('#account', alice);
    await page.click('#sign-in');
    await page.click('#connect');
    await page.getByText('Blocks enabled', { exact: true }).waitFor();
    await app.admin({ did: alice, args: ['rules', 'activate', '-'], draft: {
      rules: [{ name: 'Stream', likesOf: ['at://' + target + '/app.bsky.feed.post/liked'] }],
    } });
    await page.reload();
    const label = hasText => page.locator('#last-run').filter({ hasText }).waitFor();
    await page.click('#apply');
    await label('0 of 1 posts checked · 2 likes read');
    await page.reload();
    await label('0 of 1 posts checked · 2 likes read');
    await page.click('#run-details');
    await page.locator('#run-metrics').waitFor();
    assert.match(await page.innerText('#metric-requests'), /2 read · 0 write/);
    await page.click('#stop');
    await label('Active rules stopped');
    assert.equal(aborted, true);
    assert.equal(calls, 2);
    assert.equal(repo.records.size, 0);
    await page.click('#apply');
    await label('complete · 2 blocked');
    assert.equal(await page.innerText('#metric-requests'), '4 read · 1 write');
    assert.match(await page.innerText('#metric-sources'), /1 of 1 posts · 2 likes/);
    assert.match(await page.innerText('#metric-accounts'), /2 candidates/);
    assert.match(await page.innerText('#metric-timing'), /Block inventory/);
    await page.click('#apply');
    await label('complete · 0 blocked');
    assert.equal(await page.innerText('#metric-cache'), 'Reused cache');
    assert.equal(await page.innerText('#metric-requests'), '2 read · 0 write');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    assert.equal(polls(), 0);
  });
}
