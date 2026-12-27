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
  owned: 'Tool-owned', hold: 'On hold', retain: 'Keep existing block', allowed: 'Excluded',
};
let baseline;
let history;
let busy = false;
let review;
let profileTimer;
let tokenConfigured = false;
const handles = new Map();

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
    scheduleProfiles();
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
  const dirty = baseline && JSON.stringify(draft()) !== JSON.stringify(baseline);
  $('dirty').textContent = dirty ? 'Unsaved changes' : '';
  if (dirty && review) $('result-view').hidden = true;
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
  const handle = handles.get(did);
  const link = element('a', handle ? '@' + handle : did);
  link.dataset.did = did;
  link.href = 'https://bsky.app/profile/' + encodeURIComponent(did);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function scheduleProfiles() {
  clearTimeout(profileTimer);
  profileTimer = setTimeout(async () => {
    if (busy) return;
    const links = [...document.querySelectorAll('a[data-did]')].filter(link => !link.closest('[hidden]'));
    const remaining = [...new Set(links.map(link => link.dataset.did))].filter(did => !handles.has(did));
    if (!remaining.length) return;
    const dids = remaining.slice(0, 25);
    try {
      const profiles = await api('profiles', { dids });
      for (const did of dids) handles.set(did, profiles[did] ?? null);
      for (const link of document.querySelectorAll('a[data-did]')) {
        const handle = handles.get(link.dataset.did);
        if (handle) link.textContent = '@' + handle;
      }
      if (remaining.length > dids.length) scheduleProfiles();
    } catch {
      // DIDs stay visible when the public profile service is unavailable.
    }
  }, 250);
}

function ruleEvidence(row) {
  const evidence = element('div', undefined, 'detail');
  for (const item of row.evidence ?? row.provenance?.evidence ?? []) {
    const line = element('div', item.rule + ' · ');
    if (item.post) {
      const [, author, key] = item.post.match(/^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/) ?? [];
      if (author && key) {
        const link = element('a', 'Liked this post');
        link.href = 'https://bsky.app/profile/' + encodeURIComponent(author) + '/post/' + encodeURIComponent(key);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        line.append(link);
      }
    } else {
      line.append('Direct account match');
    }
    evidence.append(line);
  }
  if (!evidence.childElementCount) evidence.textContent = row.rules?.join(', ') || '—';
  return evidence;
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
  $('schedule').textContent = data.paused ? 'Automation paused' : 'Automation unpaused';
  $('pause').textContent = data.paused ? 'Unpause automation' : 'Pause automation';
  const last = data.lastRun;
  $('last-run').textContent = last ? 'Last check ' + (last.status === 'review' ? 'was deferred' : last.status) +
    ' · ' + formatTime(last.finishedAt ?? last.startedAt) : '';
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
    const why = element('td');
    why.append(ruleEvidence(entry));
    row.append(who, status, why, controls);
    return row;
  }));

  $('events-empty').hidden = data.events.length > 0;
  const displayedRuns = new Set();
  $('events').replaceChildren(...data.events.map(event => {
    const row = element('li');
    const time = element('time', formatTime(event.at));
    time.dateTime = event.at;
    const detail = element('div');
    detail.append(element('strong', eventNames[event.action] ?? event.action), profile(event.did));
    if (event.rules?.length) detail.append(ruleEvidence(event));
    if (event.reason) detail.append(element('p', event.reason));
    const provenance = event.provenance;
    if (provenance && event.action === 'blocked') {
      const ruleRevision = provenance.kind === 'submit' ? '' : ' · Rules ' + provenance.revision.slice(0, 8);
      const info = element('p', 'Run ' + provenance.run.slice(0, 8) + ruleRevision);
      info.title = 'Run ' + provenance.run + (ruleRevision ? ' · Rules ' + provenance.revision : '');
      detail.append(info);
      if (!displayedRuns.has(provenance.run) && data.entries.some(entry =>
        ['owned', 'deleting', 'creating'].includes(entry.kind) && entry.provenance?.run === provenance.run)) {
        displayedRuns.add(provenance.run);
        detail.append(button('Undo this run', () => undo(provenance.run)));
      }
    }
    row.append(time, detail);
    return row;
  }));
}

async function refreshHistory() {
  showHistory(await api('history'));
  const status = await api('rules/status');
  $('rule-status').textContent = status.draftActive
    ? 'The saved draft matches your active rules.'
    : 'The saved draft has changes awaiting activation.';
}

async function loadActiveRules() {
  const policy = await api('rules/active');
  const rules = policy.rules.map(rule => {
    const section = element('section');
    section.append(element('h3', rule.name));
    for (const did of rule.subjects ?? []) {
      const item = element('p');
      item.append(profile(did));
      section.append(item);
    }
    if (rule.likesOf?.length) section.append(ruleEvidence({ evidence: rule.likesOf.map(post => ({ rule: rule.name, post })) }));
    return section;
  });
  const allow = element('div');
  if (policy.allow.length) {
    allow.append(element('h3', 'Allowlist'));
    for (const did of policy.allow) {
      const item = element('p');
      item.append(profile(did));
      allow.append(item);
    }
  }
  $('active-rules-content').replaceChildren(
    ...(rules.length ? rules : [element('p', 'No active rules.')]), allow,
  );
}

async function refreshConnection() {
  const session = await api('session');
  if (!session.hosted) return;
  $('hosted-controls').hidden = false;
  $('submission-settings').hidden = false;
  $('connection').textContent = session.authorized ? 'Block automation connected' : 'Block automation disconnected';
  $('connect').hidden = session.authorized;
  $('disconnect').hidden = !session.authorized;
}

function showSubmissionToken({ configured, token }) {
  tokenConfigured = configured;
  $('submission-status').textContent = configured ? 'A submission token is configured.' : 'No submission token.';
  $('rotate-submission-token').textContent = configured ? 'Rotate token' : 'Create token';
  $('rotate-submission-token').hidden = false;
  $('revoke-submission-token').hidden = !configured;
  $('submission-token-value').textContent = token ?? '';
  $('submission-secret').hidden = !token;
}

function showPlan(title, rows, approval) {
  review = approval;
  const creates = rows.filter(row => row.action === 'create').length;
  $('review-actions').hidden = !approval;
  $('once').hidden = creates === 0;
  $('result-title').textContent = title;
  const removals = rows.filter(row => row.action === 'delete').length;
  const summary = removals ? removals + ' blocks eligible for removal' :
    creates + ' new blocks · ' + (rows.length - creates) + ' other results';
  $('result-summary').textContent = rows.length === 0 ? 'No matching accounts.' :
    summary;
  $('result-table').hidden = rows.length === 0;
  $('result-rows').replaceChildren(...rows.map(item => {
    const row = element('tr');
    const who = element('td');
    who.append(profile(item.did));
    const description = element('td', planNames[item.action] ?? item.action);
    if (item.reason) description.append(element('span', item.reason, 'detail'));
    const why = element('td');
    why.append(ruleEvidence(item));
    row.append(who, description, why);
    return row;
  }));
  $('result-view').hidden = false;
  $('result-view').focus();
  scheduleProfiles();
}

function showTab(name) {
  for (const view of ['rules', 'history']) {
    $(view + '-view').hidden = view !== name;
    if (view === name) $(view + '-tab').setAttribute('aria-current', 'page');
    else $(view + '-tab').removeAttribute('aria-current');
  }
  $('result-view').hidden = true;
  scheduleProfiles();
}

function undo(id) {
  if (!confirm('Release the blocks still owned by this run and put those accounts on hold?')) return;
  task(async () => {
    const result = await api('undo', { id });
    await refreshHistory();
    const count = result.filter(row => row.applied === 'release').length;
    notify('Released ' + count + (count === 1 ? ' block and put it on hold.' : ' blocks and put them on hold.'));
  }, 'Checking which blocks this run still owns…');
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
$('active-rules').addEventListener('toggle', () => {
  if ($('active-rules').open) task(async () => { await loadActiveRules(); notify(''); });
});
$('submission-settings').addEventListener('toggle', async () => {
  if ($('submission-settings').open) {
    $('rotate-submission-token').hidden = true;
    $('revoke-submission-token').hidden = true;
    try {
      showSubmissionToken(await api('submission-token'));
    } catch (error) {
      $('submission-status').textContent = error.message;
    }
  } else {
    $('submission-token-value').textContent = '';
    $('submission-secret').hidden = true;
  }
});
$('rotate-submission-token').addEventListener('click', () => {
  if (tokenConfigured && !confirm('Rotate the token? The current token will stop working immediately.')) return;
  task(async () => {
    const result = await api('submission-token', { action: 'rotate' });
    showSubmissionToken($('submission-settings').open ? result : { configured: result.configured });
    notify('');
  });
});
$('revoke-submission-token').addEventListener('click', () => {
  if (!confirm('Revoke the daemon’s submission token?')) return;
  task(async () => { showSubmissionToken(await api('submission-token', { action: 'revoke' })); notify(''); });
});
$('copy-submission-token').addEventListener('click', () => task(async () => {
  await navigator.clipboard.writeText($('submission-token-value').textContent);
  notify('Token copied.');
}));
$('rules-view').addEventListener('input', markDirty);
$('close-result').addEventListener('click', () => { $('result-view').hidden = true; });
$('add-rule').addEventListener('click', () => {
  addRule().querySelector('.rule-name').focus();
  markDirty();
});
$('reload').addEventListener('click', () => task(async () => {
  loadRules(await api('rules'));
  $('result-view').hidden = true;
  notify('Saved draft loaded.');
}));
$('preview').addEventListener('click', () => task(async () => {
  const { plan } = await api('rules/preview', draft());
  showPlan('Preview of unsaved edits', plan.filter(row => row.rules.length > 0));
  notify('');
}));
$('save').addEventListener('click', () => task(async () => {
  loadRules(await api('rules/save', draft()));
  $('result-view').hidden = true;
  await refreshHistory();
  notify('Draft saved. Review it to block once or activate the rules.');
}));
$('review').addEventListener('click', () => task(async () => {
  if (JSON.stringify(draft()) !== JSON.stringify(baseline)) {
    notify('Save your edits before opening a review.', true);
    return;
  }
  const result = await api('rules/review', {});
  showPlan('Review saved draft', result.plan, result);
  notify('');
}));
$('activate').addEventListener('click', () => task(async () => {
  await api('rules/activate', { id: review.id });
  $('result-view').hidden = true;
  await refreshHistory();
  if ($('active-rules').open) await loadActiveRules();
  notify('Rules activated. Scheduled runs use these rules when automation is connected and unpaused.');
}));
$('once').addEventListener('click', () => task(async () => {
  const result = await api('rules/once', { id: review.id });
  $('result-view').hidden = true;
  await refreshHistory();
  const count = result.filter(row => row.applied === 'create').length;
  notify('Created ' + count + (count === 1 ? ' new block.' : ' new blocks.'));
}, 'Applying the reviewed accounts…'));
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
  notify(history.paused ? 'Automation paused.' : 'Automation unpaused.');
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
