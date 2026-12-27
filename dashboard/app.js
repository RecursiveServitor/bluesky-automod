const $ = id => document.getElementById(id);
const ruleList = $('rules-list');
const singleDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const stateNames = {
  owned: 'Tool-owned', external: 'Existing block', held: 'On hold',
  creating: 'Create pending', deleting: 'Removal pending',
};
const eventNames = {
  blocked: 'Blocked', observed: 'Existing block found', held: 'Put on hold',
  kept: 'Kept manually', resumed: 'Hold cleared', released: 'Released', pruned: 'Pruned',
};
const planNames = {
  create: 'Would block', delete: 'Would remove', existing: 'Already blocked',
  owned: 'Tool-owned', hold: 'On hold', retain: 'Keep existing block',
};
let baseline;
let history;
let busy = false;

async function request(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Automod-Request': '1' },
    body: JSON.stringify(body),
  };
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

const api = (path, body) => request('/api/' + path, body);

function notify(message, error = false) {
  const notice = $('notice');
  notice.classList.toggle('error', error);
  notice.textContent = message;
  notice.hidden = !message;
}

async function task(work, message = 'Working…') {
  if (busy) return;
  busy = true;
  notify(message);
  const buttons = [...document.querySelectorAll('button[data-busy]')];
  const fields = [...document.querySelectorAll('textarea, input')];
  for (const button of buttons) button.disabled = true;
  for (const field of fields) field.readOnly = true;
  try {
    await work();
  } catch (error) {
    notify(error.message, true);
  } finally {
    busy = false;
    for (const button of buttons) button.disabled = false;
    for (const field of fields) field.readOnly = false;
  }
}

function lines(value) {
  return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function addRule(rule = {}) {
  const card = $('rule-template').content.firstElementChild.cloneNode(true);
  card.querySelector('.rule-name').value = rule.name ?? '';
  card.querySelector('.subjects').value = (rule.subjects ?? []).join('\n');
  card.querySelector('.posts').value = (rule.likesOf ?? []).join('\n');
  card.querySelector('.remove-rule').addEventListener('click', () => {
    card.remove();
    markDirty();
  });
  ruleList.append(card);
  return card;
}

function draft() {
  return {
    revision: baseline?.revision,
    allow: lines($('allow').value),
    rules: [...ruleList.querySelectorAll('.rule-card')].map(card => ({
      name: card.querySelector('.rule-name').value.trim(),
      subjects: lines(card.querySelector('.subjects').value),
      likesOf: lines(card.querySelector('.posts').value),
    })),
  };
}

function markDirty() {
  $('dirty').textContent = baseline && JSON.stringify(draft()) !== JSON.stringify(baseline) ? 'Unsaved changes' : '';
}

function loadRules(policy) {
  ruleList.replaceChildren();
  for (const rule of policy.rules) addRule(rule);
  $('allow').value = policy.allow.join('\n');
  baseline = draft();
  baseline.revision = policy.revision;
  markDirty();
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function profile(did) {
  const link = element('a', did);
  link.href = 'https://bsky.app/profile/' + encodeURIComponent(did);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function button(label, work) {
  const control = element('button', label, 'button secondary');
  control.type = 'button';
  control.dataset.busy = '';
  control.addEventListener('click', work);
  return control;
}

function formatTime(date) {
  return singleDate.format(new Date(date));
}

function showHistory(data) {
  history = data;
  $('account').textContent = data.account;
  $('schedule').textContent = data.paused ? 'Scheduled checks paused' : 'Scheduled checks unpaused';
  $('pause').textContent = data.paused ? 'Unpause scheduled runs' : 'Pause scheduled runs';
  const last = data.lastRun;
  $('last-run').textContent = last ? 'Last check ' + last.status + ' · ' + formatTime(last.finishedAt ?? last.startedAt) : '';
  $('run-error').textContent = last?.error ?? '';
  $('run-error').hidden = !last?.error;

  $('tracked-empty').hidden = data.entries.length > 0;
  $('tracked-table').hidden = data.entries.length === 0;
  $('tracked').replaceChildren(...data.entries.map(entry => {
    const row = element('tr');
    const who = element('td');
    who.append(profile(entry.did));
    const status = element('td', stateNames[entry.kind]);
    if (entry.reason) status.append(element('span', entry.reason, 'detail'));
    const controls = element('td');
    if (['external', 'owned'].includes(entry.kind)) controls.append(button('Keep', () => changeBlock('keep', entry)));
    if (entry.kind === 'owned' || entry.deleteMode === 'release') {
      controls.append(button('Release', () => changeBlock('release', entry)));
    }
    if (entry.kind === 'held') controls.append(button('Clear hold', () => changeBlock('resume', entry)));
    row.append(who, status, element('td', entry.rules?.join(', ') || '—'), controls);
    return row;
  }));

  $('events-empty').hidden = data.events.length > 0;
  $('events').replaceChildren(...data.events.map(event => {
    const row = element('li');
    const time = element('time', formatTime(event.at));
    time.dateTime = event.at;
    const detail = element('div');
    detail.append(element('strong', eventNames[event.action] ?? event.action), profile(event.did));
    const reasons = [event.rules?.join(', '), event.reason].filter(Boolean).join(' · ');
    if (reasons) detail.append(element('p', reasons));
    row.append(time, detail);
    return row;
  }));
}

async function refreshHistory() {
  showHistory(await api('history'));
}

async function refreshConnection() {
  const session = await api('session');
  if (!session.hosted) return;
  $('hosted-controls').hidden = false;
  $('connection').textContent = session.authorized ? 'Block automation connected' : 'Block automation disconnected';
  $('connect').hidden = session.authorized;
  $('disconnect').hidden = !session.authorized;
}

function showPlan(title, rows) {
  $('result-title').textContent = title;
  $('result-summary').textContent = rows.length === 0 ? 'No matching changes.' :
    rows.length + (rows.length === 1 ? ' account in this view.' : ' accounts in this view.');
  $('result-table').hidden = rows.length === 0;
  $('result-rows').replaceChildren(...rows.map(item => {
    const row = element('tr');
    const who = element('td');
    who.append(profile(item.did));
    const description = element('td', planNames[item.action] ?? item.action);
    if (item.reason) description.append(element('span', item.reason, 'detail'));
    row.append(who, description, element('td', item.rules?.join(', ') || '—'));
    return row;
  }));
  $('result-view').hidden = false;
  $('result-view').focus();
}

function showTab(name) {
  for (const view of ['rules', 'history']) {
    $(view + '-view').hidden = view !== name;
    if (view === name) $(view + '-tab').setAttribute('aria-current', 'page');
    else $(view + '-tab').removeAttribute('aria-current');
  }
  $('result-view').hidden = true;
}

async function changeBlock(action, entry) {
  await task(async () => {
    const result = await api(action, { did: entry.did });
    await refreshHistory();
    const held = result.find(item => item.action === 'hold');
    if (held) notify(held.reason);
    else notify({ keep: 'Block kept manually.', release: 'Tool-owned block released.', resume: 'Hold cleared.' }[action]);
  });
}

$('rules-tab').addEventListener('click', () => showTab('rules'));
$('history-tab').addEventListener('click', () => showTab('history'));
$('rules-view').addEventListener('input', markDirty);
$('close-result').addEventListener('click', () => { $('result-view').hidden = true; });
$('add-rule').addEventListener('click', () => {
  addRule().querySelector('.rule-name').focus();
  markDirty();
});
$('reload').addEventListener('click', () => task(async () => {
  loadRules(await api('rules'));
  $('result-view').hidden = true;
  notify('Saved rules loaded.');
}));
$('preview').addEventListener('click', () => task(async () => {
  const { plan } = await api('rules/preview', draft());
  showPlan('Draft preview', plan.filter(row => row.rules.length > 0));
  notify('');
}));
$('save').addEventListener('click', () => task(async () => {
  loadRules(await api('rules/save', draft()));
  $('result-view').hidden = true;
  notify('Rules saved.');
}));
$('refresh-history').addEventListener('click', () => task(async () => {
  await refreshHistory();
  notify('');
}));
$('preview-prune').addEventListener('click', () => task(async () => {
  const plan = await api('plan', { prune: true });
  showPlan('Pruning preview', plan.filter(row => row.action === 'delete'));
  notify('');
}));
$('pause').addEventListener('click', () => task(async () => {
  if (!history) return;
  await api(history.paused ? 'unpause' : 'pause', {});
  await refreshHistory();
  notify(history.paused ? 'Scheduled checks paused.' : 'Scheduled checks unpaused.');
}));
$('apply').addEventListener('click', () => task(async () => {
  let result;
  try {
    result = await api('apply', {});
  } finally {
    await refreshHistory();
  }
  const created = result.filter(row => row.applied === 'create').length;
  notify(created ? 'Check complete. New blocks: ' + created + '.' : 'Check complete. No new blocks.');
}, 'Checking saved rules…'));

$('connect').addEventListener('click', () => task(async () => {
  const { url } = await request('/auth/grant', {});
  window.location.assign(url);
}, 'Opening Bluesky authorization…'));
$('disconnect').addEventListener('click', () => task(async () => {
  const result = await request('/auth/disconnect', {});
  await refreshConnection();
  notify(result.revocationConfirmed ? 'Block automation disconnected.' :
    'Block automation disconnected here. Bluesky could not confirm revocation.');
}));
$('sign-out').addEventListener('click', () => task(async () => {
  await request('/auth/logout', {});
  window.location.assign('/');
}));

task(async () => {
  await refreshConnection();
  loadRules(await api('rules'));
  await refreshHistory();
  const status = new URLSearchParams(location.search).get('auth');
  if (status) window.history.replaceState(null, '', '/');
  if (status === 'failed') notify('Bluesky authorization could not be completed. Try again.', true);
  else notify(status === 'connected' ? 'Block automation connected.' : '');
}, 'Loading dashboard…');
