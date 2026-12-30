import { actionNames, actionLabel, actionName, badge, muteStates } from './badges.js';

const $ = id => document.getElementById(id);
const ruleList = $('rules-list');
const singleDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function fillActions(field, value, inherit = false) {
  if (inherit) field.add(new Option('Use list default', ''));
  for (const action of Object.keys(actionNames)) {
    field.add(new Option(actionLabel(action), action));
  }
  field.value = value ?? (inherit ? '' : 'block');
}
fillActions($('import-action'));
const stateNames = {
  owned: 'Managed by Automod', external: 'Existing block', held: 'On hold',
  creating: 'Block pending', deleting: 'Removal pending',
};
const eventNames = {
  muted: 'Muted', unmuted: 'Unmuted', 'mute-held': 'Mute on hold', 'mute-restored': 'Previous mute restored',
  'mute-observed': 'Existing mute found', 'mute-kept': 'Mute kept manually', 'mute-resumed': 'Mute hold cleared',
  blocked: 'Blocked', observed: 'Existing block found', held: 'Put on hold',
  kept: 'Kept manually', resumed: 'Hold cleared', released: 'Released', pruned: 'Pruned',
};
const planNames = {
  create: 'Would block', delete: 'Would remove', existing: 'Already blocked',
  owned: 'Managed by Automod', hold: 'On hold', retain: 'Keep existing block', allowed: 'Excluded',
};
let baseline;
let history;
let busy = false;
let previewId;
let previewTrigger;
let profileTimer;
let tokenConfigured = false;
let hosted = false;
let inspected;
let latestRun;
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

function notify(message, error = false, batch = false) {
  $('feedback').hidden = !message;
  $('feedback').classList.toggle('error', error);
  $('view-batch').hidden = !batch;
  const notice = $('notice');
  notice.classList.toggle('error', error);
  notice.textContent = message;
  notice.hidden = !message;
}

$('dismiss').onclick = () => notify('');
$('view-batch').onclick = () => {
  showTab('history');
  const element = $('batches').hidden ? $('history-heading') : $('batches');
  element.tabIndex = -1;
  element.focus();
  element.scrollIntoView({ block: 'start' });
  notify('');
};

async function task(work, message = 'Working…') {
  if (busy) return;
  busy = true;
  notify(message);
  const buttons = [...document.querySelectorAll('[data-busy]')];
  const fields = [...document.querySelectorAll('textarea:not([readonly]), input:not([readonly])')];
  for (const button of buttons) button.disabled = true;
  for (const field of fields) field.readOnly = true;
  try {
    await work();
  } catch (error) {
    notify(error.message, true);
  } finally {
    busy = false;
    for (const button of buttons) button.disabled = false;
    $('apply').disabled = latestRun?.status === 'running';
    for (const field of fields) field.readOnly = false;
    scheduleProfiles();
    updateHistory();
  }
}

function lines(value) {
  return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function editedLists() {
  return [...$('list-cards').children].map(card => ({
    name: card.dataset.name,
    ...(card.querySelector('.list-action').value !== 'block' && { action: card.querySelector('.list-action').value }),
    enabled: card.querySelector('.enabled').checked,
    subjects: lines(card.querySelector('textarea').value),
    includes: card.includedNames,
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
    const action = element('label', 'Default action');
    const select = element('select', undefined, 'list-action');
    select.dataset.busy = '';
    fillActions(select, list.action);
    action.append(select);
    const enabled = checkbox('Enable automation', 'enabled', list.enabled);
    const update = () => {
      const active = enabled.firstChild.checked;
      card.classList.toggle('inactive', !active);
      title.replaceChildren(element('span', list.name), badge(select.value), element('span', active ? 'Enabled' : 'Disabled', 'list-state'));
    };
    enabled.addEventListener('change', update);
    select.addEventListener('change', update);
    update();
    const manual = element('label', 'Manual members');
    const field = element('textarea');
    field.rows = 2;
    field.placeholder = 'One handle or DID per line';
    field.value = list.subjects.join('\n');
    manual.append(field);
    card.append(title, enabled, action, manual);
    card.includedNames = list.includes.filter(name => lists.some(other => other.name === name));
    if (lists.length > 1) {
      // Avoid building a quadratic number of checkboxes during a bulk import.
      const options = element('div');
      card.append(options);
      function populate() {
        if (!card.open || options.childElementCount) return;
        options.append(element('p', 'Include members of other enabled lists'));
        for (const other of lists) {
          if (other !== list) options.append(checkbox(other.name, 'included', card.includedNames.includes(other.name)));
        }
      }
      card.addEventListener('toggle', populate);
      options.addEventListener('input', () => {
        card.includedNames = [...options.querySelectorAll('.included:checked')].map(field => field.value);
      });
      populate();
    }
    const controls = element('div', undefined, 'button-row');
    if (baseline?.lists?.some(saved => saved.name === list.name)) {
      controls.append(button('Inspect saved members', () => task(() => inspectMembers(list.name))));
    }
    controls.append(button('Remove list', () => {
      const assigned = [...ruleList.querySelectorAll('.rule-list-name')].filter(select => select.value === list.name);
      if (!confirm('Remove “' + list.name + '” and its ' + assigned.length +
          ' assigned rules? Saving will also remove its daemon members and token. Existing blocks and mutes stay in place.')) return;
      for (const select of assigned) select.closest('.rule-card').remove();
      renderLists(editedLists().filter(row => row.name !== list.name));
      markDirty();
    }));
    card.append(controls);
    return card;
  }));
  for (const select of ruleList.querySelectorAll('.rule-list-name')) choices(select, lists, 'No list', select.value);
  $('list-count').textContent = lists.length;
  const filter = $('rule-filter');
  const current = filter.value;
  // List names cannot start with a dash, so '-' represents unassigned rules.
  filter.replaceChildren(new Option('All lists', ''), new Option('No list', '-'),
    ...lists.map(list => new Option(list.name, list.name)));
  filter.hidden = !lists.length;
  filter.value = lists.length && (current === '-' || lists.some(list => list.name === current)) ? current : '';
  updateListStates();
  filterRules();
}

async function inspectMembers(name) {
  const report = await api('lists/inspect', { name });
  inspected = report;
  $('member-title').textContent = name + ' · Saved membership';
  $('member-summary').textContent = report.members.length + ' members · ' + report.releasable +
    ' eligible for release. Shared actions stay in place. Released accounts go on hold.';
  $('member-rows').replaceChildren(...report.members.map(member => {
    const row = element('tr');
    const who = element('td');
    who.append(profile(member.did), element('span', stateNames[member.status] ?? 'No block', 'detail'));
    if (member.mute) who.append(badge(member.mute.moderation), element('span', muteStates[member.mute.kind], 'detail'));
    const why = element('td');
    why.append(ruleEvidence(member));
    if (member.evidence.some(item => item.source === name && item.kind === 'daemon')) {
      why.append(button('Remove daemon membership', () => task(async () => {
        await api('lists/remove', { name, did: member.did });
        await inspectMembers(name);
        notify('Daemon membership removed. Existing blocks and mutes are unchanged.');
      })));
    }
    if (member.evidence.some(item => item.source === name && ['mirror', 'snapshot'].includes(item.kind))) {
      why.append(button('Skip for this import', () => task(async () => {
        await api('imports/skip', { name, did: member.did });
        await inspectMembers(name);
        notify('Skipped for this import. Other sources and existing settings are unchanged.');
      })));
    }
    if (member.evidence.some(item => item.source === name && item.kind === 'snapshot')) {
      why.append(button('Remove from snapshot', () => task(async () => {
        await api('imports/remove', { name, did: member.did });
        await inspectMembers(name);
        notify('Snapshot membership removed. Existing blocks and mutes are unchanged.');
      })));
    }
    row.append(who, why, element('td', member.excluded ? 'Excluded' : member.shared ? 'Shared' :
      member.release || member.releaseMute ? 'Would release' : 'No change'));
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
  if (!confirm('Release ' + releasable + ' exclusive actions from “' + name + '” and put those accounts on hold?')) return;
  task(async () => {
    const result = await api('lists/release', { name, revision });
    await refreshHistory();
    await inspectMembers(name);
    notify('Released ' + result.filter(row => row.applied === 'release').length + ' actions.');
  });
});

let disabledLists = new Set();
let defaults = new Map();
function updateListStates() {
  const lists = editedLists();
  defaults = new Map(lists.map(list => [list.name, list.action]));
  disabledLists = new Set(lists.filter(list => !list.enabled).map(list => list.name));
  for (const card of ruleList.children) updateRuleSummary(card);
}
$('list-cards').addEventListener('change', event => {
  if (event.target.matches('.enabled, .list-action')) updateListStates();
});

function updateListBadge(card) {
  card.querySelector('.disabled-list').hidden = !disabledLists.has(card.querySelector('.rule-list-name').value);
}

function updateRuleSummary(card) {
  updateListBadge(card);
  const count = (selector, label) => {
    const n = lines(card.querySelector(selector).value).length;
    return n ? n + ' ' + label + (n === 1 ? '' : 's') : '';
  };
  card.querySelector('.rule-title').textContent = card.querySelector('.rule-name').value.trim() || 'Unnamed rule';
  const list = card.querySelector('.rule-list-name').value;
  const field = card.querySelector('.rule-action');
  field.options[0].text = (list ? 'List default · ' : 'Default · ') + actionLabel(defaults.get(list));
  const action = field.value || defaults.get(list);
  const marker = card.querySelector('.rule-moderation');
  if (marker.firstChild?.dataset.action !== (action ?? 'block')) marker.replaceChildren(badge(action));
  card.querySelector('.rule-info').textContent = [
    card.querySelector('.rule-list-name').value || 'No list', count('.subjects', 'account'), count('.posts', 'post'),
  ].filter(Boolean).join(' · ');
}

// Filters change visibility only. The footer always acts on the entire editor.
function filterRules() {
  const search = $('rule-search').value.trim().toLowerCase();
  // Saved posts use AT URIs. A pasted web link can use a handle instead of the DID.
  const key = search.match(/^https:\/\/bsky\.app\/profile\/[^/]+\/post\/([^/?#]+)/)?.[1];
  const list = $('rule-filter').value;
  const filtering = !!(search || list);
  let visible = 0;
  for (const card of ruleList.children) {
    const assigned = card.querySelector('.rule-list-name').value;
    const matchesList = !list || (list === '-' ? !assigned : assigned === list);
    const matchesText = !search || [...card.querySelectorAll('input,textarea,select')]
      .some(field => field.value.toLowerCase().includes(search));
    const matchesPost = key && lines(card.querySelector('.posts').value)
      .some(post => post.toLowerCase().split(/[?#]/)[0].replace(/\/$/, '').endsWith('/' + key));
    card.hidden = !matchesList || !(matchesText || matchesPost);
    if (!card.hidden) visible++;
  }
  const total = ruleList.childElementCount;
  $('rule-count').textContent = total;
  $('preview').textContent = filtering && total
    ? 'Preview all ' + total + (total === 1 ? ' rule' : ' rules') : 'Preview';
  $('rule-tools').hidden = !total && !filtering;
  $('rule-results').hidden = $('scope-note').hidden = !filtering;
  $('rule-matches').textContent = visible ? visible + ' of ' + total + (total === 1 ? ' rule' : ' rules') : 'No matching rules';
  updateFoldButton();
}

function clearFilters() {
  $('rule-search').value = $('rule-filter').value = '';
  filterRules();
}

$('rule-search').oninput = filterRules;
$('rule-filter').onchange = filterRules;
$('clear-filter').onclick = () => {
  clearFilters();
  ($('rule-tools').hidden ? $('add-rule') : $('rule-search')).focus();
};

function updateFoldButton() {
  const button = $('toggle-rules');
  button.hidden = !ruleList.querySelector('details:not([hidden]) ~ details:not([hidden])');
  const label = ruleList.querySelector('details[open]:not([hidden])') ? 'Collapse all' : 'Expand all';
  if (button.textContent !== label) button.textContent = label;
}

$('toggle-rules').onclick = () => {
  const expand = !ruleList.querySelector('details[open]:not([hidden])');
  for (const card of ruleList.children) if (!card.hidden) card.open = expand;
};
ruleList.addEventListener('toggle', updateFoldButton, true);
ruleList.addEventListener('input', event => updateRuleSummary(event.target.closest('.rule-card')));

function addRule(rule = {}, { open = true, postFirst = !!rule.likesOf?.length } = {}) {
  const card = $('rule-template').content.firstElementChild.cloneNode(true);
  card.querySelector('.rule-name').value = rule.name ?? '';
  fillActions(card.querySelector('.rule-action'), rule.action, true);
  choices(card.querySelector('.rule-list-name'), editedLists(), 'No list', rule.list);
  card.querySelector('.subjects').value = (rule.subjects ?? []).join('\n');
  card.querySelector('.posts').value = (rule.likesOf ?? []).join('\n');
  if (postFirst) card.querySelector('.rule-fields').prepend(card.querySelector('.posts').parentElement);
  card.querySelector('.preview-rule').onclick = () => previewRules(card);
  card.querySelector('.remove-rule').addEventListener('click', () => {
    card.remove();
    filterRules();
    markDirty();
  });
  updateRuleSummary(card);
  card.open = open;
  ruleList.append(card);
  $('rule-count').textContent = ruleList.childElementCount;
  $('rule-tools').hidden = false;
  return card;
}

function editedRules() {
  return {
    revision: baseline?.revision,
    lists: editedLists(),
    allow: lines($('allow').value),
    rules: [...ruleList.querySelectorAll('.rule-card')].map(card => ({
      name: card.querySelector('.rule-name').value.trim(),
      ...(card.querySelector('.rule-action').value && { action: card.querySelector('.rule-action').value }),
      ...(card.querySelector('.rule-list-name').value && { list: card.querySelector('.rule-list-name').value }),
      subjects: lines(card.querySelector('.subjects').value),
      likesOf: lines(card.querySelector('.posts').value),
    })),
  };
}

function markDirty() {
  const dirty = baseline && JSON.stringify(editedRules()) !== JSON.stringify(baseline);
  $('dirty').textContent = dirty ? 'Unsaved changes' : '';
  $('empty-rules').hidden = !!ruleList.childElementCount;
  updateFoldButton();
  showImpact();
  closeResult();
  $('members').hidden = true;
}

function showImpact() {
  const count = history?.interruptedBatches.length ?? 0;
  $('batch-impact').hidden = !count || !$('dirty').textContent;
  $('batch-impact').textContent = count + ' pending ' + (count === 1 ? 'batch' : 'batches') +
    '. Saving keeps approvals and skips newly excluded or withdrawn matches.';
}

function openRules() {
  return [...ruleList.children].map(card => card.open);
}

function loadRules(policy, { restoring = false, expanded = [] } = {}) {
  ruleList.replaceChildren();
  if (!restoring) baseline = policy;
  renderLists(policy.lists ?? []);
  $('submission-settings').open = false;
  choices($('token-list'), policy.lists ?? [], 'Unlisted submissions', $('token-list').value);
  policy.rules.forEach((rule, i) => addRule(rule, { open: expanded[i] ?? false }));
  filterRules();
  $('allow').value = policy.allow.join('\n');
  if (!restoring) baseline = editedRules();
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
    const links = [...document.querySelectorAll('a[data-did], #account[data-did]')].filter(link => !link.closest('[hidden]'));
    const remaining = [...new Set(links.map(link => link.dataset.did))].filter(did => !handles.has(did));
    if (!remaining.length) return;
    const dids = remaining.slice(0, 25);
    try {
      const profiles = await api('profiles', { dids });
      for (const did of dids) handles.set(did, profiles[did] ?? null);
      for (const link of document.querySelectorAll('a[data-did], #account[data-did]')) {
        const handle = handles.get(link.dataset.did);
        if (handle) link.textContent = '@' + handle;
      }
      if (remaining.length > dids.length) scheduleProfiles();
    } catch {
      // DIDs stay visible when the public profile service is unavailable.
    }
  }, 250);
}

function precedence(row) {
  const sources = row.evidence ?? row.provenance?.evidence ?? [];
  const actions = new Set(sources.map(item => item.moderation ?? 'block'));
  if (actions.size < 2) return '';
  const winner = sources.find(item => (item.moderation ?? 'block') === 'block') ??
    sources.find(item => item.moderation === 'mute');
  if (!winner) return 'Repost and quote post mutes combine.';
  const source = [winner.source ?? winner.list, winner.rule].filter(Boolean).join(' · ');
  return (winner.moderation === 'mute' ? 'Full mute overrides partial mutes' : 'Public block overrides mutes') +
    ' because of “' + source + '”.';
}

function ruleEvidence(row, explain = false) {
  const evidence = element('div', undefined, 'detail');
  const reason = explain && precedence(row);
  if (reason) evidence.append(element('strong', reason, 'precedence'));
  for (const item of row.evidence ?? row.provenance?.evidence ?? []) {
    const route = item.list ? item.list + (item.source && item.source !== item.list ? ' via ' + item.source : '') + ' · ' : '';
    const line = element('div', route + item.rule + ' · ' + actionName(item.moderation));
    if (item.post) {
      const [, author, key] = item.post.match(/^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/) ?? [];
      if (author && key) {
        const link = element('a', 'Liked this post');
        link.href = 'https://bsky.app/profile/' + encodeURIComponent(author) + '/post/' + encodeURIComponent(key);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        line.append(' · ', link);
      }
    } else if (item.uri) {
      line.append(' · ', sourceLink({ ...item, name: 'Public source' }));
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

function historyQuery() {
  const query = {};
  if (history?.subject) query.account = history.subject;
  if (history?.tracked.page > 1) query.tracked = history.tracked.page;
  if (history?.changes.page > 1) {
    query.changes = history.changes.page;
    query.through = history.changes.through;
  }
  const batch = history?.interruptedBatches.find(item => item.remaining);
  if (batch) {
    query.batch = batch.previewId;
    query.candidates = batch.candidates.page;
  }
  return query;
}

function navigateHistory(query, focus) {
  task(async () => {
    await refreshHistory(query);
    $(focus)?.focus();
    notify('');
  });
}

function pageControls(container, key, range) {
  showPager(container, range, number => {
    const query = { ...historyQuery(), [key]: number };
    if (key === 'changes') query.through = range.through;
    navigateHistory(query, container.id);
  });
}

function showPager(container, { page, pages, total, start, end }, go) {
  container.replaceChildren();
  if (!total) return;
  if (page > 1) container.append(button('Previous', () => go(page - 1)));
  container.append(element('span', (start + 1) + '–' + end + ' of ' + total));
  if (page < pages) container.append(button('Next', () => go(page + 1)));
}

function showBatches(batches) {
  showImpact();
  $('batch-count').textContent = batches.length ? ' (' + batches.length + ')' : '';
  $('history-tab').setAttribute('aria-label', 'Moderation history' + (batches.length ? ', ' + batches.length + ' pending' : ''));
  $('batches').hidden = !batches.length;
  const expanded = new Set([...$('batch-list').querySelectorAll('details[open]')].map(card => card.dataset.id));
  $('batch-list').replaceChildren(...batches.map(({ previewId, runId, startedAt, candidates, remaining, retryAt, suspended, error }) => {
    const details = element('details');
    details.dataset.id = previewId;
    details.open = expanded.has(previewId);
    const count = candidates.total;
    const summary = element('summary', formatTime(startedAt) + ' · ' + count +
      (count === 1 ? ' account' : ' accounts') + ' to recheck · Run ' + runId.slice(0, 8));
    const list = element('ul');
    const pages = element('div', undefined, 'button-row');
    pages.id = 'batch-' + previewId;
    pages.tabIndex = -1;
    if (remaining) pageControls(pages, 'candidates', candidates);
    else if (count) pages.append(button('View accounts', () =>
      navigateHistory({ ...historyQuery(), batch: previewId, candidates: 1 }, pages.id)));
    for (const candidate of remaining ?? []) {
      const item = element('li');
      item.append(profile(candidate.did), ' ', badge(candidate.moderation), ruleEvidence(candidate));
      list.append(item);
    }
    const controls = element('div', undefined, 'button-row');
    const running = history.lastRun?.id === runId && history.lastRun.status === 'running';
    if (!running) controls.append(button(count ? 'Resume batch' : 'Finish batch', () => blockOnce(previewId, runId)));
    controls.append(button('Discard remaining', () => task(async () => {
      await api('rules/discard', { id: previewId });
      await refreshHistory();
      notify('Remaining batch discarded. Existing blocks and mutes are unchanged.');
    })));
    const status = running ? 'Running' : history.paused ? 'Automation paused' : suspended === 'authorization' ? 'Reconnect automation to retry' :
      suspended ? 'Manual retry needed' : retryAt ? 'Next retry after ' + formatTime(retryAt) :
      hosted && !$('connection').classList.contains('connected') ? 'Enable automation to start' :
      hosted ? 'Queued' : 'Waiting for the next scheduled check';
    summary.append(element('span', status, 'detail'));
    details.append(summary, element('p', error), pages, list, controls);
    return details;
  }));
}

function showProgress({ paused, lastRun }) {
  latestRun = lastRun;
  $('schedule').textContent = paused ? 'Automation paused' : 'Automation unpaused';
  $('schedule').hidden = hosted && !paused;
  $('schedule').classList.toggle('paused', paused);
  $('pause-label').textContent = paused ? 'Resume' : 'Pause';
  $('pause').ariaLabel = $('pause').title = paused ? 'Resume automation' : 'Pause automation';
  $('pause-icon').setAttribute('d', paused ? 'M6 4v16l13-8z' : 'M8 5v14M16 5v14');
  const running = lastRun?.status === 'running';
  $('apply').disabled = busy || running;
  const bar = $('run-progress');
  const progress = lastRun?.progress;
  bar.hidden = !running;
  const name = { apply: 'Active rules', tick: 'Scheduled check', once: 'One-time batch', submit: 'Submission' }[lastRun?.kind] ?? 'Check';
  let label = '';
  if (running) {
    if (progress?.total) {
      const { total, created, removed, includesRemovals } = progress;
      bar.max = total;
      bar.value = created + removed;
      label = name + ' · ' + (created + removed) + ' of ' + total +
        (progress.muted !== undefined ? ' changes · ' + (created - progress.muted) + ' blocked · ' + progress.muted + ' muted' +
          (removed ? ' · ' + removed + ' removed' : '') : includesRemovals ? ' changes · ' + created + ' blocked · ' + removed + ' removed' : ' blocked');
    } else {
      bar.removeAttribute('value');
      label = name + ' · Checking accounts…';
    }
  } else if (lastRun) {
    const result = lastRun.status === 'review' ? 'was deferred' : lastRun.status;
    label = name + ' ' + result;
    if (progress) {
      label += ' · ' + (progress.created - (progress.muted ?? 0)) + ' blocked';
      if (progress.muted) label += ' · ' + progress.muted + ' muted';
      if (progress.removed) label += ' · ' + progress.removed + ' removed';
    }
    label += ' · ' + formatTime(lastRun.finishedAt ?? lastRun.startedAt);
  }
  if ($('last-run').textContent !== label) $('last-run').textContent = label;
  const message = lastRun?.error ?? (progress?.needsMuteGrant ? 'Mutes skipped. Enable muting in Settings.' : '');
  $('run-error').textContent = message;
  $('run-error').hidden = !message;
}

let stream;
let latestStatus;
let historyPending = false;
let refreshing = false;
let historyTimer;

function connectProgress() {
  if (!hosted || !history || stream || document.hidden) return;
  const source = stream = new EventSource('/api/events');
  const warning = $('progress-warning');
  source.onerror = () => {
    if (source !== stream) return;
    warning.textContent = source.readyState === EventSource.CLOSED ?
      'Live updates stopped. Reload to reconnect or sign in again.' : 'Live updates unavailable. Retrying…';
    warning.hidden = false;
  };
  source.onmessage = event => {
    if (source !== stream) return;
    const status = JSON.parse(event.data);
    if (status.account !== history.account) return location.reload();
    warning.hidden = true;
    latestStatus = status;
    showProgress(status);
    if (history.paused !== status.paused) {
      const restoreFocus = rememberHistoryFocus();
      history.paused = status.paused;
      showBatches(history.interruptedBatches);
      restoreFocus();
    }
    // Keep the editor intact. Only fetch detailed rows on a boundary or
    // when the user can see the history changing.
    historyPending = true;
    if (status.refresh) {
      clearTimeout(historyTimer);
      historyTimer = undefined;
      updateHistory();
    } else if (!$('history-view').hidden && !$('history-view').contains(document.activeElement) && !historyTimer) {
      historyTimer = setTimeout(() => {
        historyTimer = undefined;
        updateHistory();
      }, 1000);
    }
  };
}

function disconnectProgress() {
  stream?.close();
  stream = undefined;
  clearTimeout(historyTimer);
  historyTimer = undefined;
}
window.addEventListener('pagehide', disconnectProgress);
window.addEventListener('pageshow', connectProgress);
document.addEventListener('visibilitychange', () => document.hidden ? disconnectProgress() : connectProgress());

async function updateHistory() {
  if (!historyPending || busy || refreshing || historyTimer || !stream) return;
  historyPending = false;
  refreshing = true;
  const previous = history;
  const before = latestStatus;
  try {
    const next = await api('history/page', { group: 'runs', ...historyQuery() });
    if (history !== previous) return;
    if (busy) {
      historyPending = true;
      return;
    }
    if (next.account !== previous.account) return location.reload();
    if (JSON.stringify(next) !== JSON.stringify(previous)) {
      showHistory(next, before);
      scheduleProfiles();
      if (previous.interruptedBatches.length && !next.interruptedBatches.length &&
          next.lastRun?.kind === 'once' && next.lastRun.status === 'complete') {
        notify('Batch complete. See Moderation history for details.', false, true);
      }
    }
  } catch {
    $('progress-warning').textContent = 'Could not refresh moderation history. Reload to try again.';
    $('progress-warning').hidden = false;
  } finally {
    refreshing = false;
    updateHistory();
  }
}

// Status events can arrive while a history control is focused. Match the
// account or job and action, never a row index that can shift under the user.
function rememberHistoryFocus() {
  const active = document.activeElement;
  const row = active.closest('#tracked tr, #events li, #batch-list details, #tracked-pages, #changes-pages');
  if (!row) return () => {};
  const identity = row.dataset.key ?? row.dataset.id ?? row.id;
  const parent = row.parentElement;
  const match = node => node.tagName === active.tagName &&
    (node.tagName === 'SUMMARY' || (active.href ? node.href === active.href : node.textContent === active.textContent));
  return () => {
    if (active.isConnected && active === document.activeElement) return;
    const updated = [...parent.children].find(item => (item.dataset.key ?? item.dataset.id ?? item.id) === identity);
    const control = updated && [...updated.querySelectorAll('button,a,summary')].find(match);
    (control ?? updated?.querySelector('summary,a,button') ?? $('refresh-history')).focus({ preventScroll: true });
  };
}

function showHistory(data, before) {
  const restoreFocus = rememberHistoryFocus();
  // A history response can be older than a stream event received in flight.
  if (latestStatus !== before) {
    data.paused = latestStatus.paused;
    data.lastRun = latestStatus.lastRun;
  }
  history = data;
  $('account').dataset.did = data.account;
  $('account').textContent = handles.get(data.account) ? '@' + handles.get(data.account) : data.account;
  $('account-did').textContent = data.account;
  showProgress(data);
  showBatches(data.interruptedBatches);

  $('history-filter').textContent = data.subject ? 'Showing tracked status and changes for ' + data.subject : '';
  $('history-clear').hidden = !data.subject;
  $('tracked-empty').textContent = data.subject ? 'This account is currently untracked.' : 'Tracked accounts will appear after a run.';
  $('events-empty').textContent = data.subject ? 'No changes recorded for this account.' : 'There are no recorded changes yet.';
  pageControls($('tracked-pages'), 'tracked', data.tracked);
  pageControls($('changes-pages'), 'changes', data.changes);
  if (data.newer) $('changes-pages').append(button('Show latest (' + data.newer + ' new)', () => {
    const query = historyQuery();
    delete query.changes;
    delete query.through;
    navigateHistory(query, 'changes-pages');
  }));
  $('action-help').hidden = data.entries.length === 0;
  $('tracked-empty').hidden = data.entries.length > 0;
  $('tracked-table').hidden = data.entries.length === 0;
  const table = $('tracked');
  const existing = new Map([...table.children].map(row => [row.dataset.key, row]));
  const rows = data.entries.map(entry => {
    const key = JSON.stringify([entry, baseline?.revision]);
    const old = existing.get(entry.did);
    if (old?.signature === key) return old;
    const row = element('tr');
    row.dataset.key = entry.did;
    row.signature = key;
    const who = element('td');
    who.append(profile(entry.did));
    const status = element('td');
    if (entry.kind !== 'mute') status.append(
      badge('block', entry.kind === 'held' ? 'Block on hold' : undefined),
      entry.kind === 'held' ? '' : element('div', stateNames[entry.kind]));
    if (entry.reason) status.append(element('span', entry.reason, 'detail'));
    const controls = element('td');
    if (['external', 'owned'].includes(entry.kind)) controls.append(button('Keep manually', () => changeBlock('keep', entry)));
    if (['owned', 'creating'].includes(entry.kind) || entry.deleteMode === 'release') {
      controls.append(button('Unblock and hold', () => changeBlock('release', entry)));
    }
    if (entry.kind === 'held') controls.append(button('Clear hold', () => changeBlock('resume', entry)));
    const why = element('td');
    if (entry.kind !== 'mute') why.append(ruleEvidence(entry, true));
    if (entry.mute) {
      const mute = entry.mute;
      status.append(badge(mute.moderation), element('div', muteStates[mute.kind]));
      if (mute.reason) status.append(element('span', mute.reason, 'detail'));
      why.append(ruleEvidence(mute, true));
      if (['external', 'owned'].includes(mute.kind)) controls.append(button('Keep mute manually', () => changeBlock('keep-mute', entry)));
      if (mute.kind === 'owned') controls.append(button('Restore previous mute', () => changeBlock('release-mute', entry)));
      if (['held', 'pending'].includes(mute.kind)) controls.append(button('Clear mute hold', () => changeBlock('resume-mute', entry)));
    }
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
  });
  rows.forEach((row, i) => {
    if (table.children[i] !== row) table.insertBefore(row, table.children[i] ?? null);
  });
  while (table.childElementCount > rows.length) table.lastElementChild.remove();

  $('events-empty').hidden = data.events.length > 0;
  renderChanges(data);
  restoreFocus();
}

function eventDetail(event) {
  const row = element('div', undefined, 'event-row');
  const time = element('time', formatTime(event.at));
  time.dateTime = event.at;
  const detail = element('div');
  const title = element('div', undefined, 'event-title');
  if (['blocked', 'muted'].includes(event.action)) title.append(badge(event.moderation));
  else title.append(element('strong', eventNames[event.action] ?? event.action));
  title.append(profile(event.did));
  detail.append(title);
  if (event.rules?.length) detail.append(ruleEvidence(event, true));
  if (event.reason) detail.append(element('p', event.reason));
  row.append(time, detail);
  return row;
}

// Keep long runs together in the timeline. Fetch the account rows only
// when expanded, pinned to the number of writes shown in the summary.
function runDetails({ subject, account, undoableRuns }, event, expanded, page) {
  const { run, kind, revision } = event.provenance;
  const { blocked, muted } = event.group;
  const total = blocked + muted;
  const label = { submit: 'Daemon submission', apply: 'Saved rules', tick: 'Scheduled check', once: 'One-time batch' }[kind] ?? 'Run';
  const details = element('details');
  const summary = element('summary', label + ' · ' + formatTime(event.at));
  const counts = element('span', undefined, 'outcomes');
  if (blocked) counts.append(badge('block', blocked + ' blocked'));
  if (muted) counts.append(badge('mute', muted + ' muted'));
  if (subject) counts.append(element('span', 'For this account'));
  summary.append(counts);
  const version = revision && kind !== 'submit';
  const info = element('p', 'Run ' + run.slice(0, 8) + (version ? ' · Rules ' + revision.slice(0, 8) : ''));
  info.title = 'Run ' + run + (version ? ' · Rules ' + revision : '');
  const pages = element('div', undefined, 'button-row run-pages');
  pages.tabIndex = -1;
  const content = element('div');
  details.append(summary, info, pages, content);
  if (undoableRuns.includes(run)) details.append(button('Undo entire run', () => undo(run)));

  async function load(number, focus = false) {
    content.textContent = 'Loading changes…';
    pages.replaceChildren();
    try {
      const result = await api('history/page', {
        run, changes: number, through: total, ...(subject && { account: subject }),
      });
      if (!details.isConnected) return;
      if (result.account !== account) return location.reload();
      details.dataset.page = result.changes.page;
      content.replaceChildren(...result.events.map(eventDetail));
      if (result.changes.pages > 1) showPager(pages, result.changes, n => load(n, true));
      if (focus) pages.focus();
      scheduleProfiles();
    } catch (error) {
      content.replaceChildren(element('p', error.message, 'field-error'), button('Try again', () => load(number, true)));
    }
  }
  if (total === 1) content.append(eventDetail(event));
  else details.ontoggle = () => {
    if (details.open && !content.hasChildNodes()) load(page);
  };
  details.open = expanded;
  return details;
}

function renderChanges(data) {
  const previous = new Map([...$('events').children].map(node => [node.dataset.key, node]));
  const rows = data.events.map(event => {
    const run = event.group && event.provenance.run;
    const key = run || JSON.stringify([event.did, event.at, event.action]);
    const old = previous.get(key);
    const signature = JSON.stringify([event, data.subject, data.undoableRuns.includes(run)]);
    if (run && old?.signature === signature) return old;
    const row = element('li');
    row.dataset.key = key;
    row.signature = signature;
    const details = old?.querySelector('details');
    row.append(run ? runDetails(data, event, !!details?.open, Number(details?.dataset.page ?? 1)) : eventDetail(event));
    return row;
  });
  // Reuse unchanged runs so expanding or paging one survives live updates.
  rows.forEach((row, i) => {
    if ($('events').children[i] !== row) $('events').insertBefore(row, $('events').children[i] ?? null);
  });
  while ($('events').childElementCount > rows.length) $('events').lastElementChild.remove();
}

async function refreshHistory(query = historyQuery()) {
  const before = latestStatus;
  const data = await api('history/page', { group: 'runs', ...query });
  if (history && data.account !== history.account) return location.reload();
  if (latestStatus === before) historyPending = false;
  showHistory(data, before);
  connectProgress();
}

$('history-search').addEventListener('submit', event => {
  event.preventDefault();
  const account = $('history-account').value.trim();
  navigateHistory(account ? { account } : {}, 'history-account');
});
$('history-clear').addEventListener('click', () => {
  $('history-account').value = '';
  navigateHistory({}, 'history-account');
});

function closeResult() {
  previewId = undefined;
  previewTrigger = undefined;
  $('activate').classList.replace('secondary', 'primary');
  $('result-view').hidden = true;
}

async function refreshConnection() {
  const session = await api('session');
  if (!session.hosted) return;
  hosted = true;
  $('settings-tab').hidden = false;
  $('connection').hidden = false;
  $('hosted-controls').hidden = false;
  $('sessions').hidden = $('extension').hidden = false;
  $('submission-settings').hidden = false;
  $('connection').textContent = !session.authorized ? 'Automation disconnected' :
    session.muteAuthorized ? 'Blocks and mutes enabled' : 'Blocks enabled';
  $('enable-mutes').hidden = !!session.muteAuthorized;
  $('mute-access').textContent = session.muteAuthorized ? 'Private muting enabled' :
    'Enable muting to read and update private account, repost and quote post mutes on Bluesky.';
  $('connect').hidden = session.authorized;
  $('disconnect').hidden = !session.authorized;
  $('schedule').hidden = !history?.paused;
  $('connection').classList.toggle('connected', session.authorized);
}

const tokenChoices = [...$('token-actions').querySelectorAll('input')];
function showSubmissionToken({ configured, token, actions }) {
  for (const box of tokenChoices) box.checked = !actions || actions.includes(box.value);
  tokenConfigured = configured;
  $('submission-status').textContent = configured ?
    'Current token allows ' + (actions ? actions.map(item => actionName(item)).join(', ') : 'all actions') + '. Rotate to change access.' :
    'No submission token.';
  $('rotate-submission-token').textContent = configured ? 'Rotate token' : 'Create token';
  $('rotate-submission-token').hidden = false;
  $('revoke-submission-token').hidden = !configured;
  $('submission-token-value').textContent = token ?? '';
  $('submission-secret').hidden = !token;
}

function outcomeSummary(rows, reviewOnly) {
  if (!rows.length) return ['No matching accounts.'];
  if (reviewOnly) return [rows.length + (rows.length === 1 ? ' obsolete setting' : ' obsolete settings')];
  let blocks = 0, mutes = 0, excluded = 0, held = 0;
  for (const row of rows) {
    if (row.action === 'allowed') excluded++;
    else if (row.action === 'hold') held++;
    else if (row.action === 'create') {
      if (row.moderation) mutes++;
      else blocks++;
    }
  }
  const unchanged = rows.length - blocks - mutes - excluded - held;
  const counts = [];
  if (blocks) counts.push(badge('block', blocks + (blocks === 1 ? ' public block' : ' public blocks')));
  if (mutes) counts.push(badge('mute', mutes + (mutes === 1 ? ' private mute' : ' private mutes')));
  if (excluded) counts.push(element('span', excluded + ' excluded'));
  if (held) counts.push(element('span', held + ' on hold'));
  if (unchanged) counts.push(element('span', unchanged + ' unchanged'));
  return counts;
}

function showPlan(title, rows, id, scope) {
  previewId = id;
  const creates = rows.filter(row => row.action === 'create').length;
  $('once-top').hidden = !id;
  $('preview-actions').hidden = !id || rows.length < 4;
  const mutes = rows.filter(row => row.action === 'create' && row.moderation).length;
  const operation = mutes === creates && rows.some(row => row.moderation) ? 'Mute' : mutes ? 'Apply' : 'Block';
  const label = operation + ' once · ' + creates + (creates === 1 ? ' account' : ' accounts');
  $('once-top').textContent = $('once').textContent = label;
  $('result-title').textContent = title;
  $('result-scope').textContent = scope ?? 'Review only. Your existing settings stay in place.';
  const summary = $('result-summary');
  summary.replaceChildren(...outcomeSummary(rows, !scope));
  if (rows.some(row => row.needsMuteGrant)) {
    summary.append(element('strong', 'Mutes skipped. Enable muting in Settings.', 'grant-warning'));
  }
  $('bottom-summary').replaceChildren(...Array.from(summary.children, node => node.cloneNode(true)));
  $('activate').classList.toggle('primary', !id);
  $('activate').classList.toggle('secondary', !!id);
  $('result-table').hidden = rows.length === 0;
  function page(number) {
    const start = (number - 1) * 25;
    const end = Math.min(start + 25, rows.length);
    const pager = $('preview-pages');
    showPager(pager, { page: number, pages: Math.ceil(rows.length / 25), total: rows.length, start, end }, n => {
      page(n);
      pager.focus();
      pager.scrollIntoView({ block: 'center' });
    });
    $('result-rows').replaceChildren(...rows.slice(start, end).map(item => {
      const row = element('tr');
      const who = element('td');
      who.append(profile(item.did));
      const description = element('td');
      if (item.action === 'create') {
        if (item.narrowing) description.append('Narrow to ');
        description.append(badge(item.effective ?? item.moderation));
      } else {
        const labels = item.moderation
          ? { existing: 'Already covered', retain: 'Keep', delete: 'Restore previous mute' }
          : { delete: 'Unblock' };
        description.append(labels[item.action] ?? planNames[item.action] ?? item.action);
        if (item.action !== 'allowed') description.append(' ', badge(item.effective ?? item.moderation));
      }
      if (item.reason) description.append(element('span', item.reason, 'detail'));
      const why = element('td');
      why.append(ruleEvidence(item, item.action !== 'allowed' && item.action !== 'delete'));
      row.append(who, description, why);
      return row;
    }));
    scheduleProfiles();
  }
  page(1);
  $('result-view').hidden = false;
  $('result-view').focus();
  $('result-view').scrollIntoView({ block: 'start' });
}

function showTab(name) {
  if ($(name + '-view').hidden && !busy) notify('');
  if (name === 'history') updateHistory();
  for (const view of ['rules', 'imports', 'history', 'settings']) {
    $(view + '-view').hidden = view !== name;
    if (view === name) $(view + '-tab').setAttribute('aria-current', 'page');
    else $(view + '-tab').removeAttribute('aria-current');
  }
  closeResult();
  scheduleProfiles();
}

function undo(id) {
  if (!confirm('Undo this entire run, including accounts outside the current view? Released accounts go on hold. Actions shared with other active lists stay in place.')) return;
  task(async () => {
    const result = await api('undo', { id });
    await refreshHistory();
    const count = result.filter(row => row.applied === 'release').length;
    const skipped = result.filter(row => row.action === 'skipped').length;
    notify('Released ' + count + (count === 1 ? ' action.' : ' actions.') + (skipped ? ' Skipped ' + skipped + '.' : ''));
  }, 'Checking which actions this run still owns…');
}

async function changeBlock(action, entry) {
  await task(async () => {
    const result = await api(action, { did: entry.did });
    await refreshHistory();
    const held = result.find(item => item.action === 'hold');
    if (held) notify(held.reason);
    else notify({ 'keep-mute': 'Mute kept manually.', 'release-mute': 'Previous mute setting restored.',
      'resume-mute': 'Mute hold cleared.', keep: 'Block kept manually.', release: 'Unblocked and put on hold.', resume: 'Hold cleared.' }[action]);
  });
}

$('settings-tab').addEventListener('click', () => showTab('settings'));
$('jump-lists').onclick = () => {
  $('list-name').focus();
  $('lists-heading').scrollIntoView({ block: 'start' });
};
$('back-rules').onclick = () => {
  $('rules-heading').focus();
  $('rules-heading').scrollIntoView({ block: 'start' });
};
$('from-post').onclick = () => {
  clearFilters();
  const names = new Set(editedRules().rules.map(rule => rule.name));
  let n = 1;
  while (names.has('Post likes ' + n)) n++;
  const card = addRule({ name: 'Post likes ' + n }, { postFirst: true });
  const posts = card.querySelector('.posts');
  posts.focus();
  posts.scrollIntoView({ block: 'center' });
  markDirty();
};

$('rules-tab').addEventListener('click', () => showTab('rules'));
$('history-tab').addEventListener('click', () => showTab('history'));
let pairing;
let expiryTimer;
function hidePairing() {
  clearTimeout(expiryTimer);
  pairing = undefined;
  $('pair-code').textContent = '';
  $('pair-secret').hidden = true;
}

let deviceRequest = 0;
async function refreshDevices() {
  // A slow read must not undo the results of a newer pairing or revocation.
  const current = ++deviceRequest;
  const panel = $('sessions');
  const error = $('sessions-error');
  panel.setAttribute('aria-busy', 'true');
  try {
    const data = await api('sessions');
    if (current !== deviceRequest) return;
    renderDevices(data);
    error.hidden = true;
    error.textContent = '';
  } catch (failure) {
    if (current !== deviceRequest) return;
    error.textContent = failure.message;
    error.hidden = false;
  } finally {
    if (current === deviceRequest) panel.setAttribute('aria-busy', 'false');
  }
}

function renderDevices({ browsers, extensions: devices }) {
  const times = item => 'Created ' + formatTime(item.created * 1000) +
    (item.lastUsed ? ' · Last used ' + formatTime(item.lastUsed * 1000) : '');
  $('browsers').replaceChildren(...browsers.map(item => {
    const row = element('div', undefined, 'button-row');
    const label = element('div', item.label + (item.current ? ' · This session' : ''));
    label.append(element('span', times(item), 'detail'),
      element('span', 'Expires ' + formatTime(item.expires * 1000), 'detail'));
    row.append(label, button('Sign out', () => task(async () => {
      const result = await api('sessions', { action: 'revoke', id: item.id });
      if (result.signedOut) return leaveDashboard();
      await refreshDevices();
      notify('Session signed out.');
    })));
    return row;
  }));
  if (!devices.some(item => item.id === pairing && item.expires)) hidePairing();
  $('devices').replaceChildren(...devices.map(item => {
    const row = element('div', undefined, 'button-row');
    const label = element('div', item.label);
    label.append(element('span', (item.scope === 'manage' ? 'Read and moderate' : 'Read only') +
      (item.expires ? ' · Pending until ' + formatTime(item.expires * 1000) : ' · Paired'), 'detail'), element('span', times(item), 'detail'));
    row.append(label, button(item.expires ? 'Cancel code' : 'Revoke', () => task(async () => {
      await api('extension/devices', { action: 'revoke', id: item.id });
      await refreshDevices();
      notify('Browser access removed.');
    })));
    return row;
  }));
  if (!devices.length) $('devices').textContent = 'No paired extensions.';
}
$('manage-devices').addEventListener('click', () => {
  if ($('sessions').open) refreshDevices();
  else $('sessions').open = true;
  $('sessions').scrollIntoView();
});
$('sign-out-all').addEventListener('click', () => {
  if (!confirm('Sign out on every browser and revoke all paired extensions and pairing codes? Automation stays active.')) return;
  task(async () => {
    await api('sessions', { action: 'revoke-all' });
    leaveDashboard();
  });
});
$('sessions').addEventListener('toggle', () => {
  if ($('sessions').open) refreshDevices();
});
$('extension').addEventListener('toggle', () => {
  if (!$('extension').open) hidePairing();
});
$('devices-refresh').addEventListener('click', refreshDevices);
$('pair-browser').addEventListener('submit', event => {
  event.preventDefault();
  task(async () => {
    hidePairing();
    const result = await api('extension/devices', { action: 'pair', label: $('device-label').value.trim(), scope: $('device-scope').value });
    if ($('extension').open) {
      pairing = result.id;
      $('pair-code').textContent = result.code;
      $('pair-secret').hidden = false;
      expiryTimer = setTimeout(hidePairing, 600000);
    }
    await refreshDevices();
    notify('');
  });
});
$('copy-code').addEventListener('click', () => task(async () => {
  await navigator.clipboard.writeText($('pair-code').textContent);
  notify('Pairing code copied.');
}));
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
  const actions = action === 'rotate' ? tokenChoices.filter(box => box.checked).map(box => box.value) : undefined;
  if (actions?.length === 0) throw new Error('Choose at least one action for the token.');
  return api('submission-token', { action, actions, list: $('token-list').value || undefined });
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
function clearRuleError() {
  const invalid = ruleList.querySelector('[aria-invalid]');
  invalid?.removeAttribute('aria-invalid');
  invalid?.removeAttribute('aria-describedby');
  $('rule-error')?.remove();
}
function validatedRules(only) {
  clearRuleError();
  const policy = editedRules();
  const names = new Set();
  for (const [i, rule] of policy.rules.entries()) {
    if (only && ruleList.children[i] !== only) continue;
    if (rule.name && !names.has(rule.name)) {
      names.add(rule.name);
      continue;
    }
    if (ruleList.children[i].hidden) clearFilters();
    ruleList.children[i].open = true;
    const field = ruleList.children[i].querySelector('.rule-name');
    const message = rule.name ? 'Choose a unique rule name.' : 'Enter a rule name.';
    const error = element('span', message, 'field-error');
    error.id = 'rule-error';
    field.after(error);
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', error.id);
    field.focus();
    field.scrollIntoView({ block: 'center' });
    throw new Error(message);
  }
  if (only) {
    policy.rules = [policy.rules[[...ruleList.children].indexOf(only)]];
    policy.lists = policy.lists.map(list => ({ ...list, subjects: [] }));
  }
  return policy;
}
$('rules-view').addEventListener('input', event => {
  if (event.target.matches('.rule-name')) clearRuleError();
  if (event.target.id !== 'list-name' && !event.target.closest('#rule-tools')) markDirty();
});
$('close-result').onclick = () => {
  const trigger = previewTrigger;
  closeResult();
  const target = trigger?.getClientRects().length ? trigger : $('preview');
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'center' });
};
$('add-rule').addEventListener('click', () => {
  clearFilters();
  const card = addRule();
  card.querySelector('.rule-name').focus();
  card.scrollIntoView({ block: 'center' });
  markDirty();
});
function previewRules(only) {
  task(async () => {
    closeResult();
    const policy = validatedRules(only);
    const result = only
      ? await api('rules/preview-one', { rule: policy.rules[0].name, policy })
      : await api('rules/preview', policy);
    const count = policy.rules.length;
    const title = only ? 'Only “' + result.rule + '”' :
      count === 1 ? 'One rule and all list members' : count ? 'All ' + count + ' rules and list members' : 'All list members';
    const scope = only ? (disabledLists.has(policy.rules[0].list)
      ? 'This rule belongs to a disabled list.'
      : 'Only this rule supplies matches. Your allowlist still applies.') :
      'Includes every enabled source, even when filtered.';
    previewTrigger = only ? only.querySelector('.preview-rule') : $('preview');
    showPlan(title, result.plan.filter(row => row.rules.length > 0), result.previewId, scope);
    notify('');
  }, only ? 'Checking this rule…' : 'Checking all rules and list members…');
}
$('preview').onclick = () => previewRules();
$('activate').addEventListener('click', () => task(async () => {
  loadRules(await api('rules/activate', validatedRules()), { expanded: openRules() });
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
      notify('Batch queued. Track progress in Moderation history.', false, true);
      await refreshHistory();
      return;
    }
    await refreshHistory();
    const count = result.filter(row => row.applied === 'create').length;
    notify('Batch complete. Applied ' + count + (count === 1 ? ' change' : ' changes') + (runId ? ' on this attempt.' : '.'));
  }, 'Checking accounts from the original preview…');
}
$('once-top').addEventListener('click', () => blockOnce(previewId));
$('once').addEventListener('click', () => blockOnce(previewId));
$('refresh-history').addEventListener('click', () => task(async () => {
  await refreshHistory();
  notify('');
}));
$('preview-prune').addEventListener('click', () => task(async () => {
  const plan = await api('plan', { prune: true });
  previewTrigger = $('preview-prune');
  showPlan('Review obsolete actions', plan.filter(row => row.action === 'delete' || row.narrowing));
  notify('');
}));
$('pause').addEventListener('click', () => task(async () => {
  if (!history) return;
  await api(history.paused ? 'unpause' : 'pause', {});
  await refreshHistory();
  notify('');
}));
$('apply').addEventListener('click', () => task(async () => {
  if (hosted) {
    await api('apply/start', {});
    await refreshHistory();
    notify('');
    return;
  }
  let result;
  try {
    result = await api('apply', {});
  } finally {
    await refreshHistory();
  }
  const created = result.filter(row => row.applied === 'create').length;
  notify(created ? 'Check complete. Applied ' + created + ' changes.' : 'Check complete. No changes.');
}, 'Checking saved rules…'));

// A single-use handoff for the same tab, account and authorization round trip.
// Keep raw field text, including incomplete edits. Never activate on return.
const handoffKey = 'automod-grant-editor';
function rememberEditor() {
  const policy = editedRules();
  if (JSON.stringify(policy) === JSON.stringify(baseline) && !$('list-name').value) return;
  const raw = [...ruleList.children].map(card => ['.rule-name', '.subjects', '.posts'].map(s => card.querySelector(s).value));
  const members = [...$('list-cards').children].map(card => [card.querySelector('textarea').value, card.open]);
  try {
    sessionStorage.setItem(handoffKey, JSON.stringify({
      account: history.account, policy, raw, expanded: openRules(), members, allow: $('allow').value, list: $('list-name').value,
    }));
  } catch {
    throw new Error('This tab could not preserve your edits. Copy them before connecting automation.');
  }
}
function restoreEditor() {
  let saved;
  try {
    const raw = sessionStorage.getItem(handoffKey);
    sessionStorage.removeItem(handoffKey);
    saved = JSON.parse(raw);
  } catch { return ''; }
  if (!saved || saved.account !== history.account) return '';
  if (saved.policy.revision !== baseline.revision) {
    $('prior-edits').value = JSON.stringify({ ...saved.policy, listName: saved.list }, null, 2);
    $('recovered').hidden = false;
    $('recovered').open = true;
    return 'Saved rules changed. Review your earlier edits before continuing.';
  }
  loadRules(saved.policy, { restoring: true, expanded: saved.expanded });
  [...ruleList.children].forEach((card, index) => {
    ['.rule-name', '.subjects', '.posts'].forEach((s, j) => { card.querySelector(s).value = saved.raw[index][j]; });
  });
  [...$('list-cards').children].forEach((card, index) => {
    card.querySelector('textarea').value = saved.members[index][0];
    card.open = saved.members[index][1];
  });
  $('allow').value = saved.allow;
  $('list-name').value = saved.list;
  markDirty();
  return 'Your unsaved edits were restored.';
}

for (const id of ['connect', 'enable-mutes']) $(id).addEventListener('click', () => task(async () => {
  const { url } = await request('/auth/grant', id === 'enable-mutes' ? { mutes: true } : {});
  rememberEditor();
  window.location.assign(url);
}, 'Opening Bluesky authorization…'));
$('disconnect').addEventListener('click', () => task(async () => {
  const result = await request('/auth/disconnect', {});
  await refreshConnection();
  notify(result.revocationConfirmed ? '' : 'Automation disconnected here. Bluesky could not confirm revocation.',
    !result.revocationConfirmed);
}));
function leaveDashboard() {
  try { sessionStorage.removeItem(handoffKey); } catch { /* Storage is optional. */ }
  window.location.assign('/');
}
$('sign-out').addEventListener('click', () => task(async () => {
  await request('/auth/logout', {});
  leaveDashboard();
}));

task(async () => {
  await refreshConnection();
  loadRules(await api('rules'));
  await refreshHistory();
  const restored = hosted ? restoreEditor() : '';
  const status = new URLSearchParams(location.search).get('auth');
  let destination = location.hash;
  try {
    destination ||= sessionStorage.getItem('automod-view') ?? '';
    sessionStorage.removeItem('automod-view');
  } catch { /* Browser storage is optional. */ }
  if (hosted && destination === '#extension') {
    showTab('settings');
    $('extension').open = true;
    $('extension').scrollIntoView();
  }
  const link = new URLSearchParams(destination.slice(1));
  if (link.has('view')) {
    window.history.replaceState(null, '', '/');
    if (link.get('owner') !== history.account) throw new Error('Sign in with the same account as your paired browser.');
    const subject = link.get('subject');
    if (link.get('view') === 'history') {
      if (subject && /^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(subject)) {
        await refreshHistory({ account: subject });
        $('history-account').value = subject;
      }
      showTab('history');
    } else if (link.get('view') === 'imports') {
      showTab('imports');
      const key = link.get('key');
      if (/^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(subject) && key && /^[a-zA-Z0-9._~:-]+$/.test(key)) {
        $('import-links').value = 'at://' + subject + '/app.bsky.graph.list/' + key;
        const action = link.get('moderation') ?? 'block';
        if (!Object.hasOwn(moderationNames, action)) throw new Error('Unknown import action.');
        $('import-action').value = action;
        $('import-mode').value = link.get('mode') === 'mirror' ? 'mirror' : 'snapshot';
        updateMode();
      }
      await refreshImports();
    }
  }
  if (status) window.history.replaceState(null, '', '/');
  const message = status === 'failed' ? 'Bluesky authorization could not be completed. Try again.' : '';
  notify([message, restored].filter(Boolean).join(' '), status === 'failed');
}, 'Loading dashboard…');

let importReview;
const importSkips = new Map();
function invalidateImport() {
  importReview = undefined;
  importSkips.clear();
  $('import-skips').open = false;
  $('import-skipped').replaceChildren();
  $('import-rows').replaceChildren();
  $('import-review').hidden = true;
}

function importPerson(did, control) {
  const row = element('div', undefined, 'import-person');
  const info = element('div');
  info.append(profile(did));
  row.append(info, control);
  return row;
}

function updateEstimate() {
  if (!importReview) return;
  const count = $('import-enable').checked
    ? importReview.creates - [...importSkips.values()].filter(action => action === 'create').length : 0;
  $('import-estimate').replaceChildren(badge(importReview.action), ' ' + count +
    (count === 1 ? ' estimated change' : ' estimated changes') + ' · ' + importSkips.size + ' skipped');
}

function showSkips() {
  $('import-skips').hidden = !importSkips.size;
  $('import-skip-count').textContent = 'Skipped accounts (' + importSkips.size + ')';
  $('import-skipped').replaceChildren(...Array.from(importSkips.keys(), did =>
    importPerson(did, button('Include', () => {
      importSkips.delete(did);
      showImportPage(importReview.accounts);
      $('import-skip-count').focus();
    }))));
  updateEstimate();
}

const importActions = { create: 'Would apply', blocked: 'Already covered', held: 'On hold', excluded: 'Excluded' };
function showImportPage(result) {
  importReview.accounts = result;
  const pages = $('import-pages');
  showPager(pages, result.range, number => browseImport(result.filter, number));
  if (!result.range.total) pages.textContent = 'No matching accounts in this preview.';
  if (result.subject) pages.append(element('span', result.subject, 'detail'));
  $('import-rows').replaceChildren(...result.members.map(member => {
    const { did, action, reason, lists } = member;
    const update = () => {
      const skipped = importSkips.has(did);
      toggle.textContent = skipped ? 'Include' : 'Skip';
      toggle.setAttribute('aria-label', toggle.textContent + ' ' + did);
      row.classList.toggle('skipped', skipped);
    };
    const toggle = button('', () => {
      if (importSkips.has(did)) importSkips.delete(did);
      else importSkips.set(did, action);
      update();
      showSkips();
    });
    const row = importPerson(did, toggle);
    row.firstChild.append(' ', action === 'create' ? badge(member.moderation) : importActions[action],
      element('span', lists.join(' · '), 'detail'));
    if (reason) row.firstChild.append(element('span', reason, 'detail'));
    update();
    return row;
  }));
  showSkips();
}

function browseImport(filter, page = 1) {
  task(async () => {
    const result = await api('imports/inspect', { id: importReview.previewId, filter, page });
    showImportPage(result);
    $('import-account').value = result.subject ? filter : '';
    $('import-filter').value = result.subject ? 'all' : filter;
    $('import-rows').scrollTop = 0;
    $('import-pages').focus();
    notify('');
  });
}

$('import-enable').addEventListener('change', updateEstimate);
$('import-search').addEventListener('submit', event => {
  event.preventDefault();
  browseImport($('import-account').value.trim() || 'all');
});
$('import-filter').addEventListener('change', () => browseImport($('import-filter').value));
$('import-reset').addEventListener('click', () => browseImport('all'));

function sourceLink(item) {
  const [, , author, , key] = item.uri.split('/');
  const link = element('a', item.name);
  link.href = 'https://bsky.app/profile/' + encodeURIComponent(author) + '/lists/' + encodeURIComponent(key);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function updateMode() {
  const mirror = $('import-mode').value === 'mirror';
  $('mode-help').textContent = mirror
    ? 'The public list owner can add accounts to future runs. Removals never undo existing actions automatically.'
    : 'Copy exactly the previewed members. Later changes on Bluesky have no effect.';
  $('commit-import').textContent = mirror ? 'Import mirror' : 'Import snapshot';
}

function showCoverage(row, result) {
  const details = element('details', undefined, 'coverage');
  const label = result.verified ? 'Eligible accounts covered' : result.error ? 'Source unavailable' : 'Coverage incomplete';
  details.append(element('summary', label + ' · ' + result.blocked + ' blocked · ' + (result.action ? result.muted + ' muted · ' : '') + result.missing.length +
    ' missing · ' + result.held.length + ' held · ' + result.excluded.length + ' excluded · ' +
    result.exceptions + ' skipped'));
  for (const [field, title] of [['missing', 'Missing'], ['held', 'On hold'], ['excluded', 'Excluded']]) {
    if (!result[field].length) continue;
    details.append(element('strong', title));
    for (const did of result[field]) {
      const line = element('div');
      line.append(profile(did));
      details.append(line);
    }
  }
  row.querySelector('.coverage')?.remove();
  row.append(details);
}

async function verifyImports(name) {
  const results = await api('imports/verify', { name });
  for (const row of $('imported').children) {
    const result = results.find(item => item.list === row.dataset.list);
    if (result) showCoverage(row, result);
  }
  notify('Checked saved memberships against Bluesky blocks and mutes.');
}

async function syncImports(name) {
  const results = await api('imports/sync', { name });
  await refreshImports();
  const failed = results.filter(result => result.error).length;
  const sum = key => results.reduce((total, result) => total + result[key], 0);
  notify('Sync finished. Added ' + sum('added') + ', removed ' + sum('removed') + ' memberships. ' +
    (failed ? failed + ' mirrors kept their last complete copy.' : 'Blocks update on the next active check.'), !!failed);
}

async function showExceptions(row, name, page = 1) {
  const { subjects, range } = await api('imports/exceptions', { name, page });
  const panel = element('div', undefined, 'exceptions');
  const pages = element('div', undefined, 'button-row');
  showPager(pages, range, next => task(() => showExceptions(row, name, next)));
  panel.append(element('p', 'Restoring lets this list act on the account on the next active check if it is a member.'), pages);
  for (const did of subjects) {
    panel.append(importPerson(did, button('Restore', () => task(async () => {
      await api('imports/restore', { name, did });
      await refreshImports();
      notify('Exception removed for ' + name + '.');
    }))));
  }
  row.querySelector('.exceptions')?.remove();
  row.append(panel);
  notify('');
}

async function refreshImports() {
  const imports = await api('imports');
  $('import-status').hidden = !imports.length;
  $('sync-all').hidden = !imports.some(item => item.mode === 'mirror');
  $('imported').replaceChildren(...imports.map(item => {
    const row = element('article');
    row.dataset.list = item.list;
    const mirror = item.mode === 'mirror';
    const title = element('strong', item.list + ' · ' + (mirror ? 'Mirror' : 'Snapshot') + ' ');
    title.append(badge(item.action), ' · ' + item.count + (item.count === 1 ? ' member' : ' members'));
    const info = element('p', 'Source ');
    info.append(sourceLink(item), ' · Last copied ' + formatTime(item.syncedAt));
    row.append(title, info);
    if (item.error) row.append(element('p', 'Sync failed. Kept the previous membership. ' + item.error, 'error'));
    const controls = element('div', undefined, 'button-row');
    controls.append(button('Verify coverage', () => task(() => verifyImports(item.list))));
    if (item.exceptions) controls.append(button('Skipped accounts (' + item.exceptions + ')',
      () => task(() => showExceptions(row, item.list))));
    if (mirror) {
      controls.append(button('Sync now', () => task(() => syncImports(item.list))));
      controls.append(button('Disconnect mirror', () => task(async () => {
        await api('imports/disconnect', { name: item.list });
        await refreshImports();
        notify('Saved the last complete membership as a snapshot. Sync stopped.');
      })));
    }
    row.append(controls);
    return row;
  }));
}

$('imports-tab').addEventListener('click', () => {
  showTab('imports');
  task(async () => { await refreshImports(); notify(''); });
});
$('sync-all').addEventListener('click', () => task(() => syncImports()));
$('verify-all').addEventListener('click', () => task(() => verifyImports()));
$('import-mode').addEventListener('change', updateMode);
updateMode();
$('import-action').addEventListener('change', invalidateImport);
$('import-links').addEventListener('input', invalidateImport);
$('public-lists').addEventListener('input', invalidateImport);
$('discover').addEventListener('click', () => task(async () => {
  invalidateImport();
  const lists = await api('imports/discover');
  $('discovered').hidden = false;
  $('select-lists').hidden = !lists.some(item => !item.imported);
  $('select-lists').textContent = 'Select all';
  $('public-lists').replaceChildren(...lists.map(item => {
    if (item.imported) return element('p', item.name + ' · Imported as ' + item.imported);
    const label = checkbox(item.name, 'public-source', false);
    label.firstChild.value = item.uri;
    label.append(element('span', item.uri.split('/').at(-1), 'detail'));
    return label;
  }));
  notify(lists.length ? '' : 'No public moderation lists found for this account.');
}, 'Reading your moderation lists…'));
$('select-lists').addEventListener('click', () => {
  const boxes = [...$('public-lists').querySelectorAll('input')];
  const select = boxes.some(box => !box.checked);
  for (const box of boxes) box.checked = select;
  $('select-lists').textContent = select ? 'Clear selection' : 'Select all';
  invalidateImport();
});
$('preview-import').addEventListener('click', () => task(async () => {
  invalidateImport();
  const sources = [...$('public-lists').querySelectorAll('input:checked')].map(field => field.value)
    .concat(lines($('import-links').value));
  if (!sources.length) throw new Error('Select a list or paste a Bluesky list link.');
  const report = await api('imports/preview', { sources, action: $('import-action').value });
  if (report.previewId && report.editRevision !== baseline.revision) {
    throw new Error('Your saved rules changed in another session. Reload the dashboard before importing.');
  }
  importReview = report;
  $('import-names').replaceChildren(...report.lists.map(item => {
    const row = element('p');
    row.append(sourceLink(item), ' → ' + item.list + ' · ' + item.count + (item.count === 1 ? ' member' : ' members'));
    return row;
  }), ...report.skipped.map(item => element('p', item.list + ' · Already imported')));
  $('import-counts').textContent = report.previewId ? report.unique + ' unique accounts · ' + report.overlapping +
    ' on multiple selected lists · ' + report.existing + ' already covered · ' + report.excluded +
    ' excluded · ' + report.held + ' held · ' + report.creates + ' potential changes before skips' : 'No new lists to import.';
  $('import-options').hidden = !report.previewId;
  $('import-filter').value = 'all';
  $('import-account').value = '';
  if (report.previewId) showImportPage(report.accounts);
  $('import-review').hidden = false;
  $('import-review').focus();
  notify('');
}, 'Reading memberships and checking existing actions…'));
$('commit-import').addEventListener('click', () => task(async () => {
  if (!importReview?.previewId) throw new Error('Preview the import again.');
  const local = editedLists();
  if (importReview.lists.some(item => local.some(list => list.name === item.list))) {
    throw new Error('A new list has the same name as an unsaved list. Save your changes and preview again.');
  }
  const result = await api('imports/' + $('import-mode').value, {
    id: importReview.previewId, enabled: $('import-enable').checked, except: [...importSkips.keys()],
  });
  invalidateImport();
  $('import-links').value = '';
  $('discovered').hidden = true;
  $('public-lists').replaceChildren();
  const saved = await api('rules');
  const additions = saved.lists.filter(list => result.lists.some(row => row.list === list.name));
  baseline.lists = saved.lists;
  baseline.revision = saved.revision;
  renderLists([...local, ...additions]);
  $('submission-settings').open = false;
  choices($('token-list'), saved.lists, 'Unlisted submissions', $('token-list').value);
  markDirty();
  await refreshImports();
  await refreshHistory();
  notify('Imported ' + result.lists.length + (result.lists.length === 1 ? ' list. ' : ' lists. ') + (result.enabled
    ? result.queued + ' actions queued.' + (history.paused ? ' Automation is paused.' :
      hosted ? ' Track progress in Moderation history.' : ' Run tick or recover to process the queue.')
    : 'Automation is disabled for these lists.'));
}, 'Saving private lists…'));
