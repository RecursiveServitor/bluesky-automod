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
let previewId;
let profileTimer;
let tokenConfigured = false;
let hosted = false;
let inspected;
let recoveryTimer;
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
  const buttons = [...document.querySelectorAll('[data-busy]')];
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

function editedLists() {
  return [...$('list-cards').children].map(card => ({
    name: card.dataset.name,
    enabled: card.querySelector('.enabled').checked,
    subjects: lines(card.querySelector('textarea').value),
    includes: [...card.querySelectorAll('.included:checked')].map(field => field.value),
  }));
}

function choices(field, lists, empty, selected) {
  field.replaceChildren(new Option(empty, ''), ...lists.map(list => new Option(list.name, list.name)));
  field.value = lists.some(list => list.name === selected) ? selected : '';
}

function checkbox(text, className, checked) {
  const label = element('label');
  const field = element('input', undefined, className);
  field.type = 'checkbox';
  field.checked = checked;
  field.value = text;
  field.dataset.busy = '';
  label.append(field, text);
  return label;
}

function renderLists(lists, open) {
  $('list-cards').replaceChildren(...lists.map(list => {
    const card = element('details', undefined, 'panel rule-card');
    card.dataset.name = list.name;
    card.open = list.name === open;
    const title = element('summary');
    const enabled = checkbox('Enable automation', 'enabled', list.enabled);
    const update = () => { title.textContent = list.name + (enabled.firstChild.checked ? ' · Enabled' : ' · Disabled'); };
    enabled.addEventListener('change', update);
    update();
    const manual = element('label', 'Manual members');
    const field = element('textarea');
    field.rows = 2;
    field.placeholder = 'One handle or DID per line';
    field.value = list.subjects.join('\n');
    manual.append(field);
    card.append(title, enabled, manual);
    if (lists.length > 1) {
      card.append(element('p', 'Include members of other enabled lists'));
      for (const other of lists) {
        if (other !== list) card.append(checkbox(other.name, 'included', list.includes.includes(other.name)));
      }
    }
    const controls = element('div', undefined, 'button-row');
    if (baseline?.lists?.some(saved => saved.name === list.name)) {
      controls.append(button('Inspect saved members', () => task(() => inspectMembers(list.name))));
    }
    controls.append(button('Remove list', () => {
      const assigned = [...ruleList.querySelectorAll('.rule-list-name')].filter(select => select.value === list.name);
      if (!confirm('Remove “' + list.name + '” and its ' + assigned.length +
          ' assigned rules? Saving will also remove its daemon members and token. Existing blocks stay in place.')) return;
      for (const select of assigned) select.closest('.rule-card').remove();
      renderLists(editedLists().filter(row => row.name !== list.name));
      markDirty();
    }));
    card.append(controls);
    return card;
  }));
  for (const select of ruleList.querySelectorAll('.rule-list-name')) choices(select, lists, 'No list', select.value);
}

async function inspectMembers(name) {
  const report = await api('lists/inspect', { name });
  inspected = report;
  $('member-title').textContent = name + ' · Saved membership';
  $('member-summary').textContent = report.members.length + ' members · ' + report.releasable +
    ' eligible for release. Shared blocks stay in place. Released accounts go on hold.';
  $('member-rows').replaceChildren(...report.members.map(member => {
    const row = element('tr');
    const who = element('td');
    who.append(profile(member.did), element('span', stateNames[member.status] ?? 'No block', 'detail'));
    const why = element('td');
    why.append(ruleEvidence(member));
    if (member.evidence.some(item => item.source === name && item.kind === 'daemon')) {
      why.append(button('Remove daemon membership', () => task(async () => {
        await api('lists/remove', { name, did: member.did });
        await inspectMembers(name);
        notify('Daemon membership removed. Existing blocks are unchanged.');
      })));
    }
    row.append(who, why, element('td', member.excluded ? 'Excluded' : member.shared ? 'Shared' :
      member.release ? 'Would release' : 'No change'));
    return row;
  }));
  $('members').hidden = false;
  $('release-list').hidden = !report.releasable;
  $('members').focus();
  notify('');
}

$('new-list').addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  const name = $('list-name').value.trim();
  const lists = editedLists();
  if (!name || name.startsWith('-') || lists.some(item => item.name === name)) return notify('Choose a unique list name.', true);
  renderLists([...lists, { name, enabled: true, subjects: [], includes: [] }], name);
  $('list-name').value = '';
  markDirty();
  notify('Use Save and activate to save the new list.');
});
$('close-members').addEventListener('click', () => { $('members').hidden = true; });
$('release-list').addEventListener('click', () => {
  const { name, revision, releasable } = inspected;
  if (!confirm('Release ' + releasable + ' exclusive blocks from “' + name + '” and put those accounts on hold?')) return;
  task(async () => {
    const result = await api('lists/release', { name, revision });
    await refreshHistory();
    await inspectMembers(name);
    notify('Released ' + result.filter(row => row.applied === 'release').length + ' blocks.');
  });
});

function addRule(rule = {}) {
  const card = $('rule-template').content.firstElementChild.cloneNode(true);
  card.querySelector('.rule-name').value = rule.name ?? '';
  choices(card.querySelector('.rule-list-name'), editedLists(), 'No list', rule.list);
  card.querySelector('.subjects').value = (rule.subjects ?? []).join('\n');
  card.querySelector('.posts').value = (rule.likesOf ?? []).join('\n');
  card.querySelector('.remove-rule').addEventListener('click', () => {
    card.remove();
    markDirty();
  });
  ruleList.append(card);
  return card;
}

function editedRules() {
  return {
    revision: baseline?.revision,
    lists: editedLists(),
    allow: lines($('allow').value),
    rules: [...ruleList.querySelectorAll('.rule-card')].map(card => ({
      name: card.querySelector('.rule-name').value.trim(),
      ...(card.querySelector('.rule-list-name').value && { list: card.querySelector('.rule-list-name').value }),
      subjects: lines(card.querySelector('.subjects').value),
      likesOf: lines(card.querySelector('.posts').value),
    })),
  };
}

function markDirty() {
  const dirty = baseline && JSON.stringify(editedRules()) !== JSON.stringify(baseline);
  $('dirty').textContent = dirty ? 'Unsaved changes' : '';
  closeResult();
  $('members').hidden = true;
}

function loadRules(policy) {
  ruleList.replaceChildren();
  baseline = policy;
  renderLists(policy.lists ?? []);
  $('submission-settings').open = false;
  choices($('token-list'), policy.lists ?? [], 'Unlisted submissions', $('token-list').value);
  for (const rule of policy.rules) addRule(rule);
  $('allow').value = policy.allow.join('\n');
  baseline = editedRules();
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
    const route = item.list ? item.list + (item.source && item.source !== item.list ? ' via ' + item.source : '') + ' · ' : '';
    const line = element('div', route + item.rule);
    if (item.post) {
      const [, author, key] = item.post.match(/^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/) ?? [];
      if (author && key) {
        const link = element('a', 'Liked this post');
        link.href = 'https://bsky.app/profile/' + encodeURIComponent(author) + '/post/' + encodeURIComponent(key);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        line.append(' · ', link);
      }
    } else if (!item.kind) {
      line.append(' · Direct account match');
    } else if (item.run) {
      line.append(' · Run ' + item.run.slice(0, 8));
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

function showBatches(batches) {
  $('batch-count').textContent = batches.length ? ' · ' + batches.length + ' pending' : '';
  $('batches').hidden = !batches.length;
  const expanded = new Set([...$('batch-list').querySelectorAll('details[open]')].map(card => card.dataset.id));
  $('batch-list').replaceChildren(...batches.map(({ previewId, runId, startedAt, remaining, retryAt, suspended, error }) => {
    const details = element('details');
    details.dataset.id = previewId;
    details.open = expanded.has(previewId);
    const count = remaining.length;
    const summary = element('summary', formatTime(startedAt) + ' · ' + count +
      (count === 1 ? ' account' : ' accounts') + ' to recheck · Run ' + runId.slice(0, 8));
    const list = element('ul');
    for (const candidate of remaining) {
      const item = element('li');
      item.append(profile(candidate.did), ruleEvidence(candidate));
      list.append(item);
    }
    const controls = element('div', undefined, 'button-row');
    const running = history.lastRun?.id === runId && history.lastRun.status === 'running';
    if (!running) controls.append(button(count ? 'Resume batch' : 'Finish batch', () => blockOnce(previewId, runId)));
    controls.append(button('Discard remaining', () => task(async () => {
      await api('rules/discard', { id: previewId });
      await refreshHistory();
      notify('Remaining batch discarded. Existing blocks are unchanged.');
    })));
    const status = running ? 'Running' : history.paused ? 'Automation paused' : suspended === 'authorization' ? 'Reconnect automation to retry' :
      suspended ? 'Manual retry needed' : retryAt ? 'Next retry after ' + formatTime(retryAt) :
      hosted && $('connection').textContent.endsWith('disconnected') ? 'Enable automation to start' :
      hosted ? 'Queued' : 'Waiting for the next scheduled check';
    summary.append(element('span', status, 'detail'));
    details.append(summary, element('p', error), list, controls);
    return details;
  }));
  clearTimeout(recoveryTimer);
  if (hosted && !history.paused && !$('disconnect').hidden && batches.some(batch => !batch.suspended)) {
    recoveryTimer = setTimeout(pollBatches, 5000);
  }
}

async function pollBatches() {
  const previous = history;
  if (!busy && !document.hidden) {
    try {
      const next = await api('history');
      if (history !== previous) return;
      if (!busy && JSON.stringify(next) !== JSON.stringify(previous)) {
        showHistory(next);
        scheduleProfiles();
        if (!next.interruptedBatches.length && next.lastRun?.kind === 'once' && next.lastRun.status === 'complete') {
          notify('Batch complete. See Block history for details.');
        }
        return;
      }
    } catch { /* Leave the last successful view in place during a temporary outage. */ }
  }
  if (history === previous) recoveryTimer = setTimeout(pollBatches, 5000);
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
  showBatches(data.interruptedBatches);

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
    if (['owned', 'creating'].includes(entry.kind) || entry.deleteMode === 'release') {
      controls.append(button('Release', () => changeBlock('release', entry)));
    }
    if (entry.kind === 'held') controls.append(button('Clear hold', () => changeBlock('resume', entry)));
    const why = element('td');
    why.append(ruleEvidence(entry));
    if (baseline?.lists?.length) {
      const current = element('div');
      why.append(button('Check membership', () => task(async () => {
        const info = await api('lists/why?did=' + encodeURIComponent(entry.did));
        current.replaceChildren(element('strong', info.excluded ? 'Excluded' : 'Current matches'),
          info.evidence.length ? ruleEvidence(info) : element('span', 'No current matches', 'detail'));
        for (const list of info.lists.filter(item => !item.enabled)) {
          current.append(element('span', list.name + ' · Disabled', 'detail'));
        }
        notify('');
      })), current);
    }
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
}

function closeResult() {
  previewId = undefined;
  $('result-view').hidden = true;
}

async function refreshConnection() {
  const session = await api('session');
  if (!session.hosted) return;
  hosted = true;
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

function showPlan(title, rows, id) {
  previewId = id;
  const creates = rows.filter(row => row.action === 'create').length;
  $('preview-actions').hidden = !id;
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
  closeResult();
  scheduleProfiles();
}

function undo(id) {
  if (!confirm('Release blocks still owned by this run and put those accounts on hold? Blocks shared with other active lists stay in place.')) return;
  task(async () => {
    const result = await api('undo', { id });
    await refreshHistory();
    const count = result.filter(row => row.applied === 'release').length;
    const skipped = result.filter(row => row.action === 'skipped').length;
    notify('Released ' + count + (count === 1 ? ' block.' : ' blocks.') + (skipped ? ' Skipped ' + skipped + '.' : ''));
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
async function refreshToken() {
  const name = $('token-list').value;
  $('submission-token-value').textContent = '';
  $('submission-secret').hidden = true;
  if ($('submission-settings').open) {
    $('rotate-submission-token').hidden = true;
    $('revoke-submission-token').hidden = true;
    try {
      const status = await api('submission-token' + (name ? '?list=' + encodeURIComponent(name) : ''));
      if ($('token-list').value === name && $('submission-settings').open) showSubmissionToken(status);
    } catch (error) {
      $('submission-status').textContent = error.message;
    }
  }
}
$('submission-settings').addEventListener('toggle', refreshToken);
$('token-list').addEventListener('change', refreshToken);
function tokenAction(action) {
  return api('submission-token', { action, list: $('token-list').value || undefined });
}
$('rotate-submission-token').addEventListener('click', () => {
  if (tokenConfigured && !confirm('Rotate the token? The current token will stop working immediately.')) return;
  task(async () => {
    const result = await tokenAction('rotate');
    showSubmissionToken($('submission-settings').open ? result : { configured: result.configured });
    notify('');
  });
});
$('revoke-submission-token').addEventListener('click', () => {
  if (!confirm('Revoke the daemon’s submission token?')) return;
  task(async () => { showSubmissionToken(await tokenAction('revoke')); notify(''); });
});
$('copy-submission-token').addEventListener('click', () => task(async () => {
  await navigator.clipboard.writeText($('submission-token-value').textContent);
  notify('Token copied.');
}));
$('rules-view').addEventListener('input', event => { if (event.target.id !== 'list-name') markDirty(); });
$('close-result').addEventListener('click', closeResult);
$('add-rule').addEventListener('click', () => {
  addRule().querySelector('.rule-name').focus();
  markDirty();
});
$('preview').addEventListener('click', () => task(async () => {
  const result = await api('rules/preview', editedRules());
  showPlan('Rule preview', result.plan.filter(row => row.rules.length > 0), result.previewId);
  notify('');
}));
$('activate').addEventListener('click', () => task(async () => {
  loadRules(await api('rules/activate', editedRules()));
  await refreshHistory();
  notify('Rules saved and activated.');
}));
function blockOnce(id, runId) {
  task(async () => {
    let result;
    try {
      result = await api(hosted && !history.paused ? 'rules/queue' : 'rules/once', { id });
    } catch (error) {
      await refreshHistory();
      if (history.interruptedBatches.some(batch => batch.previewId === id)) {
        showTab('history');
        $('batches').scrollIntoView({ block: 'nearest' });
      }
      throw error;
    }
    closeResult();
    if (result[0]?.queued) {
      notify('Batch queued. Track progress in Block history.');
      await refreshHistory();
      return;
    }
    await refreshHistory();
    const count = runId
      ? history.events.filter(event => event.action === 'blocked' && event.provenance?.run === runId).length
      : result.filter(row => row.applied === 'create').length;
    notify('Batch complete. Created ' + count + (count === 1 ? ' block.' : ' blocks.'));
  }, 'Checking accounts from the original preview…');
}
$('once').addEventListener('click', () => blockOnce(previewId));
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
