import { actionNames, actionLabel, badge, muteStates } from './badges.js';
import { deviceStorage } from './storage.js';
import { origin } from './config.js';
import { blueskyContext } from './context.js';

const api = globalThis.browser ?? chrome;
const $ = id => document.getElementById(id);
const panel = $('context');
let storage, device, context, status, busy, trigger;
const launch = new URLSearchParams(location.hash.slice(1));
let previewOnOpen = launch.get('preview');

if (launch.has('target')) {
  document.body.classList.add('panel');
} else if (api.permissions) {
  const site = { origins: ['https://bsky.app/*'] };
  const toggle = $('inline');
  api.permissions.contains(site).then(enabled => {
    toggle.checked = enabled;
    $('preferences').hidden = $('inline-setting').hidden = false;
  });
  toggle.onchange = async () => {
    const enable = toggle.checked;
    toggle.disabled = true;
    try {
      if (enable) await api.permissions.request(site);
      else await api.permissions.remove(site);
      toggle.checked = await api.permissions.contains(site);
      if (toggle.checked !== enable) notice('Site access was unchanged.');
      else notice(enable ? 'Inline controls enabled.' : 'Inline controls disabled.');
    } catch {
      toggle.checked = !enable;
      notice('Could not update site access. Check the browser extension settings.', true);
    } finally {
      toggle.disabled = false;
    }
  };
}
$('server').textContent = new URL(origin).host;
$('open').href = origin + '/#extension';

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function notice(message = '', error = false) {
  $('notice').textContent = message;
  $('notice').classList.toggle('error', error);
}

async function task(work) {
  if (busy) return;
  busy = true;
  notice('Working…');
  const controls = [...document.querySelectorAll('button, input, select')];
  controls.forEach(control => { control.disabled = true; });
  try {
    await work();
    if ($('notice').textContent === 'Working…') notice();
  } catch (error) {
    notice(error.message, true);
  } finally {
    controls.forEach(control => { control.disabled = false; });
    busy = false;
  }
}

function button(label, work, primary = false) {
  const control = node('button', label, primary ? 'primary' : '');
  control.type = 'button';
  control.onclick = () => {
    trigger = control;
    task(work);
  };
  return control;
}

function row(...children) {
  const item = node('div', '', 'row');
  item.append(...children);
  return item;
}

function ask(message, label, work) {
  const confirm = $('confirm');
  $('acting').textContent = 'Acting as ' + device.did;
  const source = $('source-post');
  source.hidden = context?.type !== 'post' || label === 'Unpair';
  if (!source.hidden) source.href = 'https://bsky.app/profile/' + encodeURIComponent(context.actor) + '/post/' + encodeURIComponent(context.key);
  $('question').textContent = message;
  $('yes').textContent = label;
  $('yes').onclick = () => {
    closeQuestion();
    task(work);
  };
  confirm.showModal();
  setTimeout(() => { if (confirm.open) $('no').focus(); }, 0);
}

function closeQuestion() {
  $('confirm').close();
}
$('confirm').onclose = () => {
  if (trigger?.isConnected) trigger.focus();
  trigger = undefined;
};
$('no').onclick = closeQuestion;

function dashboard(view, params = {}) {
  const hash = new URLSearchParams({ view, owner: device.did, ...params });
  return api.tabs.create({ url: origin + '/#' + hash });
}

async function forget() {
  await storage.remove('device');
  device = undefined;
  $('owner').textContent = '';
  closeQuestion();
  panel.replaceChildren();
  $('status').replaceChildren();
  $('device').hidden = $('connected').hidden = true;
  $('pair').hidden = false;
}

async function request(path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (path === 'command') headers.Authorization = 'Bearer ' + device.token;
  const response = await fetch(origin + '/api/extension/' + path, {
    method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    headers, body: JSON.stringify(body),
  });
  if (response.status === 401 && path === 'command') await forget();
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('Dashboard unavailable. Try again later.');
  const result = await response.json();
  if ([400, 409, 422].includes(response.status) && ['candidates', 'queue'].includes(body.action) &&
      /preview/i.test(result.error)) {
    await refresh();
    throw new Error('That preview is no longer available. Select Preview likers to review this post again.');
  }
  if (!response.ok) throw new Error(result.error || 'Request failed.');
  return result;
}
const command = (action, data = {}) => request('command', { action, ...data });

$('pair').onsubmit = event => {
  event.preventDefault();
  task(async () => {
    const code = $('code').value.trim();
    $('code').value = '';
    device = { ...await request('redeem', { code }), origin };
    await storage.set({ device });
    await refresh();
  });
};
$('disconnect').onclick = () => {
  trigger = $('disconnect');
  ask('Revoke access for this browser?', 'Unpair', async () => {
    await command('disconnect');
    await forget();
    notice('Browser unpaired.');
  });
};

function showStatus() {
  const bar = $('status');
  const line = node('div', '', 'split');
  const mode = status.paused ? 'Paused' : status.authorized ? 'Automation on' : 'Automation disconnected';
  line.append(node('strong', mode), button(status.pending ? 'History · ' + status.pending + ' pending' : 'History', () => dashboard('history')));
  bar.replaceChildren(line);
  if (status.scope === 'manage') {
    line.append(button(status.paused ? 'Resume' : 'Pause', async () => {
      await command(status.paused ? 'unpause' : 'pause');
      await refresh();
    }));
  }
  if (status.lastRun?.error) bar.append(node('p', status.lastRun.error, 'error'));
}

function chooseAction() {
  const label = node('label', 'Action');
  const select = node('select');
  select.setAttribute('aria-label', 'Action');
  for (const action of Object.keys(actionNames)) {
    const option = new Option(actionLabel(action), action);
    option.disabled = action !== 'block' && !status.muteAuthorized;
    select.add(option);
  }
  label.append(select);
  panel.append(label);
  if (!status.muteAuthorized) panel.append(node('small', 'Enable private muting in dashboard Settings.'));
  return select;
}

function save(label, action, data) {
  return button(label, () => {
    const input = data();
    const destination = input.list ? ' in “' + input.list + '”' : '';
    const description = action === 'watch' ? 'Create “' + input.name + '”' + destination +
      (input.snapshotId ? ' from the previewed likers only' : ' for current and future likes') + ' on ' + context.actor + ' / ' + input.key :
      action === 'allow' ? 'Allowlist ' + input.actor : 'Include ' + input.actor + destination;
    const warning = status.pending ? ' Pending batches keep their approvals and skip withdrawn matches.' : '';
    ask(description + '?' + (input.moderation ? ' Action: ' + actionLabel(input.moderation) + '.' : '') + ' This updates active rules.' + warning, 'Save and activate', async () => {
      const result = await command(action, input);
      await refresh();
      notice(result.changed ? 'Saved. Changes apply on the next active check.' : 'Already saved.');
    });
  });
}

function privateList(lists, optional = false) {
  const label = node('label', 'Private list');
  const select = node('select');
  if (optional) select.add(new Option('No list', ''));
  for (const list of lists) select.add(new Option(list, list));
  label.append(select);
  panel.append(label);
  return select;
}

async function profile() {
  const { subject, entry, events, allowed, lists, defaults } = await command('profile', { actor: context.actor });
  const actor = subject;
  const names = { held: 'On hold', owned: 'Managed by Automod', external: 'Existing block',
    creating: 'Create pending', deleting: 'Removal pending' };
  panel.append(node('h1', context.actor === actor ? actor : '@' + context.actor, 'profile-name'));
  if (context.actor !== actor) panel.append(node('small', actor));
  const blockStatus = node('p', names[entry?.kind] ?? 'No tracked block');
  if (entry?.kind === 'held') blockStatus.replaceChildren(badge('block', 'Block on hold'));
  else if (entry?.kind && entry.kind !== 'mute') blockStatus.prepend(badge('block'), ' ');
  panel.append(blockStatus);
  if (allowed) panel.append(node('p', 'On your allowlist'));
  if (entry?.reason) panel.append(node('small', entry.reason));
  const mute = entry?.mute;
  if (mute) {
    const currentMute = node('p', '', 'mute-status');
    currentMute.append(badge(mute.moderation), ' ', muteStates[mute.kind] ?? mute.kind);
    panel.append(currentMute);
    if (mute.reason) panel.append(node('small', mute.reason));
    if (mute.rules?.length) panel.append(node('small', mute.rules.join(' · ')));
  }
  const evidence = entry?.provenance?.evidence;
  const reasons = evidence?.length ? evidence.map(item =>
    [item.list, item.source !== item.list && item.source, item.rule, item.post].filter(Boolean).join(' · ')) : entry?.rules;
  if (reasons?.length) {
    const list = node('ul');
    for (const reason of reasons) list.append(node('li', reason));
    panel.append(list);
  }
  if (events.length) {
    const changes = node('details');
    changes.append(node('summary', 'Recent changes'));
    for (const event of events) {
      const item = node('p');
      item.append(badge(event.moderation), ' ', event.action.replaceAll('-', ' ') + ' · ' + new Date(event.at).toLocaleString());
      changes.append(item);
    }
    panel.append(changes);
  }
  panel.append(row(button('View history', () => dashboard('history', { subject }))));
  if (status.scope !== 'manage' || actor === device.did) return;
  const actions = row();
  const privateActions = node('div', '', 'private-actions');
  const publicActions = node('div', '', 'public-actions');
  function action(label, name, question) {
    const control = button(label, () => ask(actor + ' · ' + question, label, async () => {
      const result = await command(name, { actor });
      await refresh();
      notice(!actionNames[name] ? 'Account checked. Status updated.' : result.muted ? 'Muted.' :
        result.alreadyMuted ? 'Already muted.' : result.created ? 'Blocked.' :
        result.held ? 'On hold.' : result.excluded ? 'Excluded.' : 'Already blocked.');
    }));
    if (!actionNames[name]) return actions.append(control);
    control.className = 'action-choice';
    control.dataset.action = name;
    control.replaceChildren(badge(name, label));
    (name === 'block' ? publicActions : privateActions).append(control);
  }
  if ((!entry || ['mute', 'held'].includes(entry.kind)) && !allowed && status.authorized && !status.paused) {
    if (entry?.kind !== 'held') action('Block', 'block', 'Create a public individual block?');
    if (!status.muteAuthorized) panel.append(node('small', 'Enable private muting in dashboard Settings.'));
    else if (!mute?.hold && !['held', 'pending'].includes(mute?.kind)) {
      action('Mute', 'mute', 'Mute this account privately?');
      action('Mute reposts', 'mute-reposts', 'Hide reposts from this account?');
      action('Mute quote posts', 'mute-quotes', 'Hide quote posts from this account?');
    }
  }
  if (mute?.kind === 'owned' && status.muteAuthorized) {
    action('Restore previous mute', 'release-mute', 'Restore the previous mute setting and put muting on hold?');
  }
  if (['external', 'owned'].includes(mute?.kind)) action('Keep mute manually', 'keep-mute', 'Keep the mute manually?');
  if (mute?.hold || ['held', 'pending'].includes(mute?.kind)) action('Clear mute hold', 'resume-mute', 'Let rules manage this mute again?');
  if (status.authorized && (['owned', 'creating'].includes(entry?.kind) || entry?.deleteMode === 'release')) {
    action('Unblock and hold', 'release', 'Release this owned block and put the account on hold?');
  }
  if (['external', 'owned'].includes(entry?.kind)) action('Keep manually', 'keep', 'Keep the block and give up automod ownership?');
  if (entry?.kind === 'held') action('Clear hold', 'resume', 'Let rules manage this account again?');
  if (!allowed) actions.append(save('Allowlist', 'allow', () => ({ actor })));
  if (privateActions.childElementCount) panel.append(node('h2', 'Private mutes'), privateActions);
  if (publicActions.childElementCount) panel.append(node('h2', 'Public action'), publicActions);
  if (actions.childElementCount) panel.append(actions);
  if (lists.length) {
    const select = privateList(lists);
    const outcome = node('div', '', 'list-outcome');
    const update = () => outcome.replaceChildren(badge(defaults?.[select.value]));
    select.onchange = update;
    update();
    panel.append(outcome, save('Add to list', 'add', () => ({ actor, list: select.value, moderation: defaults?.[select.value] ?? 'block' })));
  }
}

async function post() {
  panel.append(node('h1', 'Post likes'), node('small', context.actor + ' · ' + context.key));
  if (status.scope !== 'manage') return panel.append(node('p', 'Pair with moderation access to manage likers.'));
  const choice = chooseAction();
  const inherit = new Option('Use list default', '');
  choice.add(inherit, 0);
  choice.value = '';
  let destination = '', ruleName = 'Likes on ' + context.key, mode = 'mirror', defaults = {};
  const effective = () => choice.value || (destination ? defaults[destination] : 'block');
  choice.onchange = () => task(() => preview());
  panel.append(previewButtons());
  if (['1', 'list'].includes(previewOnOpen)) {
    const focusList = previewOnOpen === 'list';
    previewOnOpen = null;
    await preview(focusList);
  }

  function previewButtons() {
    return row(button('Preview likers', () => preview(), true),
      button('Add likers to list', () => preview(true)));
  }

  async function preview(focusList = false, retried = false) {
    const moderation = effective();
    const blocking = moderation === 'block';
    const control = choice.parentElement;
    choice.disabled = true;
    panel.replaceChildren(control);
    const retry = previewButtons();
    let report;
    try {
      report = await command('preview', { actor: context.actor, key: context.key, moderation });
      if ((report.moderation ?? 'block') !== moderation || !report.defaults) throw new Error('Update the dashboard to use this extension.');
      defaults = report.defaults;
      if (destination && !report.lists.includes(destination)) {
        destination = '';
        throw new Error('The selected list has been removed. Preview again to choose a list.');
      }
      if (effective() !== moderation) {
        if (retried) throw new Error('List settings changed. Preview this post again.');
        return preview(focusList, true);
      }
    } catch (error) {
      if (control.isConnected) panel.append(retry);
      throw error;
    } finally { choice.disabled = false; }
    panel.replaceChildren(node('h1', report.creates + (blocking ? ' proposed block' : ' proposed mute') + (report.creates === 1 ? '' : 's')), node('small', report.total + (report.total === 1 ? ' matching account' : ' matching accounts')));
    panel.append(node('small', context.actor + ' · ' + context.key), badge(moderation), choice.parentElement);
    if (!status.muteAuthorized) panel.append(node('small', 'Enable private muting in dashboard Settings.'));
    if (report.creates) {
      const details = node('details');
      details.append(node('summary', 'Candidates'));
      const list = node('ul');
      const pager = row();
      function showPage({ candidates, range }) {
        const go = async page => showPage(await command('candidates', { id: report.previewId, page }));
        list.replaceChildren(...candidates.map(did => node('li', did)));
        list.scrollTop = 0;
        pager.replaceChildren();
        if (range.page > 1) pager.append(button('Previous', () => go(range.page - 1)));
        pager.append(node('small', (range.start + 1) + '–' + range.end + ' of ' + range.total));
        if (range.page < range.pages) pager.append(button('Next', () => go(range.page + 1)));
      }
      showPage(report);
      details.append(pager, list);
      panel.append(details);
      if (status.authorized) panel.append(row(button(blocking ? 'Block once' : 'Mute once', () => ask(
        'Queue ' + report.creates + (blocking ? ' public block' : ' private mute') + (report.creates === 1 ? '' : 's') +
          (blocking ? '' : ' (' + actionNames[moderation] + ')') +
          ' for likes on ' + context.actor + ' / ' + context.key + '?' + (status.paused ? ' Automation is paused.' : ''), 'Queue batch', async () => {
          await command('queue', { id: report.previewId, moderation });
          await refresh();
          notice('Queued. Follow progress in Moderation history.');
        }), true)));
    }
    panel.append(node('h2', 'Save as a rule'));
    const timing = node('label', 'Membership');
    const frequency = node('select');
    frequency.add(new Option('Mirror · Current and future likers', 'mirror'));
    if (report.snapshotId || mode === 'snapshot') frequency.add(new Option('Snapshot · Previewed likers only', 'snapshot'));
    frequency.value = mode;
    timing.append(frequency);
    panel.append(timing);
    const label = node('label');
    const input = node('input');
    input.value = ruleName;
    input.oninput = () => { ruleName = input.value; };
    panel.append(label);
    const select = report.lists?.length ? privateList(report.lists, true) : null;
    const hint = node('small');
    const saveRule = save('', 'watch', () => ({
      actor: report.subject, key: context.key, moderation, name: ruleName.trim(),
      inherit: !choice.value, ...(mode === 'snapshot' && { snapshotId: report.snapshotId }),
      ...(destination && { list: destination }),
    }));
    function update() {
      const source = destination ? actionLabel(defaults[destination]) : actionLabel('block');
      inherit.textContent = (destination ? 'Use list default · ' : 'Default · ') + source;
      label.replaceChildren(mode === 'snapshot' ? 'Snapshot rule name' : 'Recurring rule name', input);
      saveRule.hidden = mode === 'snapshot' && !report.snapshotId;
      hint.textContent = saveRule.hidden ? 'No likers to save in this snapshot.' : report.disabled.includes(destination) ? 'This list is disabled. Saved rules will wait until it is enabled.' : '';
      saveRule.textContent = destination ? 'Add likers to list' : mode === 'snapshot' ? 'Create snapshot rule' : 'Create recurring rule';
    }
    frequency.onchange = () => { mode = frequency.value; update(); };
    panel.append(hint, saveRule);
    update();
    if (select) {
      select.value = destination;
      select.onchange = () => {
        destination = select.value;
        if (effective() !== moderation) task(() => preview(true));
        else update();
      };
      if (focusList) select.focus();
    } else if (focusList) {
      const createList = button('Create a private list in the dashboard', () => dashboard('rules'));
      panel.append(row(createList));
      createList.focus();
    }
  }
}

async function moderationList() {
  const { key, actor } = context;
  const result = await command('list', { actor, key });
  panel.append(node('h1', result.list || 'Moderation list'), node('small', actor + ' · ' + key));
  if (result.list) {
    panel.append(badge(result.action), node('p', result.mode + ' · ' + result.blocked + ' blocked · ' + (result.action ? result.muted + ' muted · ' : '') + result.missing +
      ' missing · ' + result.held + ' held · ' + result.excluded + ' excluded'));
    if (result.error) panel.append(node('p', result.error, 'error'));
    panel.append(row(button('Manage imports', () => dashboard('imports'))));
  } else {
    panel.append(node('p', 'Review members and exceptions in the dashboard before importing.'));
    const choice = chooseAction();
    const open = mode => dashboard('imports', { subject: result.subject, mode, key, moderation: choice.value });
    panel.append(row(button('Review snapshot', () => open('snapshot'), true), button('Review mirror', () => open('mirror'))));
  }
}

async function refresh() {
  $('pair').hidden = true;
  $('connected').hidden = $('device').hidden = false;
  $('owner').textContent = 'Acting as ' + device.did;
  $('access').textContent = device.label + ' · ' + (device.scope === 'manage' ? 'Moderation' : 'Read only');
  panel.replaceChildren();
  status = await command('status');
  showStatus();
  if (context?.type === 'profile') await profile();
  else if (context?.type === 'post') await post();
  else if (context?.type === 'list') await moderationList();
  else panel.append(node('h1', 'Ready on Bluesky'), node('p', 'Open this popup on a profile, post or moderation list.'));
}

task(async () => {
  storage = await deviceStorage(api.storage.local);
  if (launch.has('target')) {
    context = blueskyContext(launch.get('target'));
    if (!context) throw new Error('Invalid Bluesky target.');
  } else {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    context = blueskyContext(tab?.url);
  }
  ({ device } = await storage.get('device'));
  if (device?.origin === origin) await refresh();
  else if (device) await forget();
  else $('pair').hidden = false;
});
