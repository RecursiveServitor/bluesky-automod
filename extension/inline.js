// Runs in the extension's isolated world. The page gets only public labels.
// All private reads, confirmations and writes happen in popup.html.
const api = globalThis.browser ?? chrome;
const postItem = '[data-testid^="feedItem-by-"],[data-testid^="postThreadItem-by-"]';
const anchors = '[data-testid="postDropdownBtn"],[data-testid="profileHeaderDropdownBtn"],' +
  '[data-testid="profileListScreen"] [data-testid="moreOptionsBtn"]';
const controls = new Map();

function target(anchor) {
  const page = blueskyContext(location.href);
  if (anchor.dataset.testid === 'profileHeaderDropdownBtn') {
    if (page?.type === 'profile') return location.origin + location.pathname;
    return;
  }
  if (anchor.dataset.testid === 'moreOptionsBtn') {
    if (page?.type === 'list') return location.origin + location.pathname;
    return;
  }
  const item = anchor.closest(postItem);
  if (!item) return;
  const author = item.dataset.testid.replace(/^(feedItem|postThreadItem)-by-/, '');
  // The expanded thread root has no timestamp link. A reply must never
  // fall back to the root, even if it is written by the same author.
  if (item.dataset.testid.startsWith('postThreadItem-by-') && !item.matches('[role="link"],a') &&
      item.closest('[data-testid="postThreadScreen"]')) {
    if (page?.type === 'post' && (page.actor === author || page.actor.startsWith('did:'))) {
      return location.origin + location.pathname;
    }
    return;
  }
  for (const link of item.querySelectorAll('a[aria-label][href*="/post/"]')) {
    if (link.closest(postItem) !== item || link.closest('[role="link"]:not(a)') !== item) continue;
    const context = blueskyContext(link.href);
    if (context?.type === 'post' && context.actor === author) return link.origin + link.pathname;
  }
}

function button(label, run) {
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = label;
  el.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    if (event.isTrusted) run();
  });
  return el;
}

function install(anchor) {
  if (controls.has(anchor)) return controls.get(anchor).updateLabel();
  if (!anchor.isConnected || !target(anchor)) return;
  const host = document.createElement('span');
  host.setAttribute('data-automod-control', '');
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    :host { display:inline-flex; align-items:center; flex:none; }
    button { font:600 14px/1.35 system-ui,sans-serif; background:transparent; color:inherit;
      padding:0; border:0; cursor:pointer; border-radius:50%; }
    button:hover { background:#2088dc21; }
    button:focus-visible { outline:2px solid #1689ed; outline-offset:2px; }
    .shield { display:grid; place-items:center; width:28px; height:28px; color:#1689ed; }
    [popover] { position:fixed; margin:0; padding:5px; inset:auto; border:1px solid #8794ab55;
      background:Canvas; color:CanvasText; color-scheme:light dark; border-radius:12px;
      box-shadow:0 6px 24px #0003; max-width:calc(100vw - 24px); }
    [popover] button { display:block; text-align:left; width:100%; padding:10px 12px; border-radius:8px; }
    small { display:block; max-width:220px; overflow-wrap:anywhere; font:13px system-ui; padding:5px 12px; }
  `;
  const menu = document.createElement('div');
  menu.popover = 'auto';
  let watch;
  function checkPosition() {
    if (!menu.matches(':popover-open') || !host.isConnected) return;
    if (shield.getBoundingClientRect().top !== position.top ||
        shield.getBoundingClientRect().left !== position.left ||
        innerWidth !== position.width || innerHeight !== position.height) {
      menu.hidePopover();
      return;
    }
    watch = requestAnimationFrame(checkPosition);
  }
  let position;
  const shield = button('', () => {
    if (menu.matches(':popover-open')) return menu.hidePopover();
    const href = target(anchor);
    const context = blueskyContext(href);
    if (!context) return;
    if (context.type !== 'post') return open(href);
    const author = document.createElement('small');
    author.textContent = context.actor;
    menu.replaceChildren(author,
      button('Preview likers', () => open(href, true)),
      button('Add likers to list', () => open(href, 'list')),
      button('Manage author', () => open(href)));
    menu.showPopover();
    const rect = shield.getBoundingClientRect();
    position = { top: rect.top, left: rect.left, width: innerWidth, height: innerHeight };
    cancelAnimationFrame(watch);
    watch = requestAnimationFrame(checkPosition);
    menu.style.left = Math.max(6, Math.min(rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 6)) + 'px';
    menu.style.top = (rect.bottom + menu.offsetHeight + 8 < innerHeight ?
      rect.bottom + 4 : Math.max(6, rect.top - menu.offsetHeight - 4)) + 'px';
    menu.querySelector('button').focus({ preventScroll: true });
    async function open(original, preview = false) {
      if (!anchor.isConnected || target(anchor) !== original) return menu.hidePopover();
      const url = context.type === 'post' && !preview ?
        'https://bsky.app/profile/' + encodeURIComponent(context.actor) : original;
      menu.hidePopover();
      shield.focus({ preventScroll: true });
      const opened = await api.runtime.sendMessage({ type: 'automod-open', href: url, preview }).catch(() => false);
      if (!opened && host.isConnected) {
        const error = document.createElement('small');
        error.textContent = 'Open Automod from the toolbar or reload Bluesky.';
        menu.replaceChildren(error);
        menu.showPopover();
      }
    }
  });
  const label = anchor.dataset.testid === 'postDropdownBtn' ? 'Post' :
    anchor.dataset.testid === 'profileHeaderDropdownBtn' ? 'Profile' : 'List';
  shield.title = label + ' · Bluesky automod';
  function labelTarget() {
    const href = target(anchor);
    const context = blueskyContext(href);
    if (!context) return;
    const link = [...(anchor.closest(postItem)?.querySelectorAll('a[aria-label]') ?? [])]
      .find(a => a.origin + a.pathname === href);
    const detail = context.type === 'post' ? ' · ' + (link?.getAttribute('aria-label') || context.key) : '';
    shield.setAttribute('aria-label', shield.title + ' · ' + context.actor + detail);
  }
  labelTarget();
  shield.addEventListener('focus', labelTarget);
  host.updateLabel = labelTarget;
  shield.className = 'shield';
  shield.innerHTML = '<svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 2 3.5 5.5V11c0 5 4 9 8.5 11 4.5-2 8.5-6 8.5-11V5.5Z"/><path d="m8 11 3 3 5-5"/></svg>';
  shadow.append(style, shield, menu);
  host.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Escape' && menu.matches(':popover-open')) {
      menu.hidePopover();
      shield.focus();
    }
  });
  for (const type of ['pointerdown', 'pointerup', 'click', 'keyup']) {
    host.addEventListener(type, event => event.stopPropagation());
  }
  const wrapper = anchor.parentElement;
  const slot = wrapper.childElementCount === 1 && !wrapper.matches(postItem) ? wrapper : anchor;
  slot.before(host);
  controls.set(anchor, host);
}

// Bluesky replaces and recycles rows as the feed scrolls. Batch DOM changes
// into a single render pass and re-read the target again on every click.
let frame;
let path;
const dirty = new Set();
function scan(root) {
  if (root.matches?.(anchors)) dirty.add(root);
  for (const anchor of root.querySelectorAll(anchors)) dirty.add(anchor);
}
function render() {
  frame = undefined;
  if (path !== location.pathname) {
    path = location.pathname;
    scan(document);
    for (const anchor of controls.keys()) dirty.add(anchor);
  }
  for (const [anchor, host] of controls) {
    if (!anchor.isConnected || !host.isConnected || (dirty.has(anchor) && (!anchor.matches(anchors) || !target(anchor)))) {
      controls.delete(anchor);
      host.remove();
      if (anchor.isConnected) dirty.add(anchor);
    }
  }
  for (const anchor of dirty) {
    if (anchor.matches(anchors)) install(anchor);
  }
  dirty.clear();
}
function schedule() {
  frame ??= requestAnimationFrame(render);
}
const observer = new MutationObserver(records => {
  for (const record of records) {
    const { target: changed } = record;
    if (record.type === 'attributes') {
      if (controls.has(changed)) dirty.add(changed);
      scan(changed);
    }
    const row = changed.closest?.(postItem);
    if (row) scan(row);
    for (const child of record.addedNodes) if (child.nodeType === 1) scan(child);
  }
  schedule();
});
function cleanup(message) {
  if (message.type !== 'automod-remove') return;
  observer.disconnect();
  cancelAnimationFrame(frame);
  window.removeEventListener('popstate', schedule);
  for (const host of controls.values()) host.remove();
  controls.clear();
  api.runtime.onMessage.removeListener(cleanup);
  delete globalThis.automodCleanup;
}

if (window.top === window && location.origin === 'https://bsky.app' && !globalThis.automodCleanup) {
  globalThis.automodCleanup = cleanup;
  api.runtime.onMessage.addListener(cleanup);
  window.addEventListener('popstate', schedule);
  observer.observe(document.body, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['href', 'data-testid', 'aria-label', 'role'] });
  render();
}
