// Restrict storage on every worker start, including upgrades with existing devices.
const api = globalThis.browser ?? chrome;
const ready = deviceStorage(api.storage.local);
ready.catch(() => console.warn('Could not secure device storage.'));
const site = 'https://bsky.app/*';
const id = 'automod-inline';
const enabled = () => api.permissions.contains({ origins: [site] });

async function sync() {
  await ready;
  const active = await enabled();
  const scripts = await api.scripting.getRegisteredContentScripts({ ids: [id] });
  if (!active) {
    if (!scripts.length) return;
    await api.scripting.unregisterContentScripts({ ids: [id] });
    // After revocation the URL may no longer be visible to the extension.
    const tabs = await api.tabs.query({});
    await Promise.allSettled(tabs.map(tab => api.tabs.sendMessage(tab.id, { type: 'automod-remove' })));
    return;
  }
  if (!scripts.length) {
    await api.scripting.registerContentScripts([{ id, matches: [site], js: ['inline.js'] }]);
  }
  // Registration handles future navigation. Cover already-open tabs too.
  const tabs = await api.tabs.query({ url: site });
  await Promise.allSettled(tabs.map(tab => api.scripting.executeScript({
    target: { tabId: tab.id }, files: ['inline.js'],
  })));
}

let pending = Promise.resolve();
function schedule() {
  pending = pending.then(sync, sync);
  pending.catch(() => console.warn('Could not update Bluesky controls.'));
  return pending;
}
function changed({ origins }) {
  if (origins?.includes(site)) schedule();
}
api.permissions.onAdded.addListener(changed);
api.permissions.onRemoved.addListener(changed);
api.runtime.onInstalled.addListener(() => schedule());
api.runtime.onStartup.addListener(() => schedule());

async function openPanel(message, sender) {
  await ready;
  if (sender.id !== api.runtime.id || !sender.tab || sender.frameId !== 0 ||
      new URL(sender.url).origin !== 'https://bsky.app' || !await enabled()) return false;
  const target = blueskyContext(message.href);
  const preview = message.preview === true ? '1' : message.preview;
  if (!target || (preview && (target.type !== 'post' || !['1', 'list'].includes(preview)))) return false;
  const params = new URLSearchParams({ target: 'https://bsky.app' + new URL(message.href).pathname });
  if (preview) params.set('preview', preview);
  const url = api.runtime.getURL('popup.html') + '#' + params;
  if (api.windows?.create) {
    try {
      await api.windows.create({ type: 'popup', url, width: 410, height: 660 });
      return true;
    } catch { /* Some platforms can only open a tab. */ }
  }
  await api.tabs.create({ url });
  return true;
}

api.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type !== 'automod-open') return;
  openPanel(message, sender).then(respond, () => respond(false));
  return true;
});
