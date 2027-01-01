import { randomUUID } from 'node:crypto';
import { validListName } from './lists.mjs';
import { didPattern, eligibleTargets, matches, resolveAccount, validAccount } from './pds.mjs';
import { pageRange } from './history.mjs';
import { policyOf } from './policy.mjs';
import { canonicalList, ownLists, sourceReader } from './public-lists.mjs';
import { planActions } from './moderation.mjs';
import { actions, masks, selection } from './actions.mjs';
import { capture, editorRevision, idPattern, narrowApprovedPlan, policyRevision, withdrawApprovalEvidence } from './review.mjs';

const filters = ['all', 'create', 'blocked', 'held', 'excluded', 'overlap'];
const validPage = value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));

export function validImportArgs(args) {
  const [, action, ...inputs] = args;
  if (!args.every(value => typeof value === 'string')) return false;
  if (!action) return args.length === 1;
  if (action === 'discover') return !inputs.length;
  if (action === 'inspect') return inputs.length >= 1 && inputs.length <= 3 && idPattern.test(inputs[0]) &&
    (inputs.length < 2 || filters.includes(inputs[1]) || validAccount(inputs[1])) &&
    (inputs.length < 3 || validPage(inputs[2]));
  if (action === 'exceptions') return validListName(inputs[0]) &&
    (inputs.length === 1 || inputs.length === 2 && validPage(inputs[1]));
  if (action === 'coverage' && inputs.length === 3 && /^snapshot=[0-9a-f-]{36}$/.test(inputs[2])) {
    return validImportArgs(args.slice(0, -1));
  }
  if (action === 'coverage') return validPage(inputs[0]) &&
    (inputs.length === 1 || inputs.length === 2 && validListName(inputs[1]));
  if (['sync', 'verify'].includes(action)) return !inputs.length || (inputs.length === 1 && validListName(inputs[0]));
  if (action === 'disconnect') return inputs.length === 1 && validListName(inputs[0]);
  if (['remove', 'skip', 'restore'].includes(action)) {
    return validListName(inputs[0]) && didPattern.test(inputs[1]) &&
      (inputs.length === 2 || (action !== 'restore' && inputs.length === 3 && /^[a-f0-9]{64}$/.test(inputs[2])));
  }
  if (!['preview', 'snapshot', 'mirror'].includes(action)) return false;
  if (action !== 'preview' && inputs[0] === 'disabled') inputs.shift();
  if (actions.includes(inputs[0])) {
    inputs.shift();
    if (idPattern.test(inputs[0])) return false;
  }
  if (action !== 'preview' && idPattern.test(inputs[0])) return inputs.length === 1 ||
    inputs.length >= 3 && inputs[1] === 'except' && inputs.slice(2).every(did => didPattern.test(did));
  return inputs.length === 1 && inputs[0] === 'all' ||
    inputs.length > 0 && inputs.every(value => /^(https:\/\/bsky\.app\/profile\/|at:\/\/)/.test(value));
}

function included({ subjects, exceptions }) {
  if (!exceptions?.length) return subjects;
  const skip = new Set(exceptions);
  return subjects.filter(did => !skip.has(did));
}

export function importedMemberships(sources) {
  return sources.flatMap(source => {
    const { list, uri, mode } = source;
    return included(source).map(did => ({ list, uri, did, mode }));
  });
}

function summary({ subjects, exceptions, ...source }) {
  return { ...source, count: included({ subjects, exceptions }).length, exceptions: exceptions?.length ?? 0 };
}

function privateName(raw, taken) {
  const base = raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().replace(/^-/, '–') || 'Imported list';
  let name = base;
  for (let i = 2; taken.has(name); i++) name = base + ' (' + i + ')';
  taken.add(name);
  return name;
}

async function prepare(inputs, active, pds, previous, editRevision) {
  const read = sourceReader(pds);
  const taken = new Set(active.lists?.map(list => list.name));
  const sources = [];
  const skipped = [];
  const seen = new Set();
  for (const input of inputs) {
    const uri = input === 'all' ? 'all' : await canonicalList(input);
    if (seen.has(uri)) continue;
    seen.add(uri);
    for (const source of await read(uri)) {
      const existing = previous.find(row => row.uri === source.uri);
      if (existing) skipped.push(summary(existing));
      else sources.push({ ...source, list: privateName(source.name, taken), syncedAt: new Date().toISOString() });
    }
  }
  return { id: randomUUID(), editRevision, sources, skipped };
}

async function coverage(sources, active, state, snapshot, pds) {
  const actionOf = source => active.lists?.find(list => list.name === source.list)?.action ?? 'block';
  const need = new Set(sources.filter(source => actionOf(source) !== 'block').flatMap(included));
  for (const did of [active.accountDid, ...active.allow, ...snapshot.subjects]) need.delete(did);
  const settings = need.size ? await pds.muteStates([...need]) : new Map();
  const allowed = new Set([active.accountDid, ...active.allow]);
  return sources.map(source => {
    const missing = [];
    const held = [];
    const excluded = [];
    const action = actionOf(source);
    const required = masks[action];
    let blocked = 0, muted = 0;
    for (const did of included(source)) {
      if (allowed.has(did)) excluded.push(did);
      else if (snapshot.subjects.has(did)) blocked++;
      else if (required && !settings.get(did)?.byList && (settings.get(did)?.mask & required) === required) muted++;
      else if (required ? state.mutes[did]?.kind === 'held' || state.mutes[did]?.hold :
        state.entries[did]?.kind === 'held') held.push(did);
      else missing.push(did);
    }
    return { ...summary(source), ...(required && { action, muted }), blocked, excluded, held, missing,
      verified: !source.error && !missing.length && !held.length };
  });
}

// Commit each complete source independently. A failed page never looks like an
// empty list, and an unavailable source cannot starve the other mirrors.
export async function syncMirrors(active, pds, sources, state, save, name, scheduled = false) {
  const read = sourceReader(pds);
  const enabled = new Set(active.lists?.filter(list => list.enabled).map(list => list.name));
  const results = [];
  for (const source of sources) {
    if (source.mode !== 'mirror' || (name && name !== source.list) || (scheduled && !enabled.has(source.list))) continue;
    const updated = { ...source, checkedAt: new Date().toISOString() };
    let added = 0;
    let removed = 0;
    try {
      pds.scan?.signal?.throwIfAborted();
      const [next] = await read(source.uri);
      pds.scan?.signal?.throwIfAborted();
      const old = new Set(included(source));
      Object.assign(updated, next, { syncedAt: updated.checkedAt });
      const fresh = new Set(included(updated));
      added = [...fresh].filter(did => !old.has(did)).length;
      const withdrawn = new Set([...old].filter(did => !fresh.has(did)));
      removed = withdrawn.size;
      if (removed) withdrawApprovalEvidence(state.previews, (ref, did) => ref.uri === source.uri && withdrawn.has(did));
      delete updated.error;
    } catch (error) {
      pds.scan?.signal?.throwIfAborted();
      updated.error = error.message;
    }
    state.importChanges = [updated];
    await save();
    results.push({ ...summary(updated), added, removed });
  }
  if (name && !results.length) throw new Error('Choose a mirrored list.');
  return results;
}

// Store the decision and source indexes alongside the frozen membership. Paging
// a preview never re-reads public lists or re-evaluates block ownership.
function previewRows(active, sources, evidence, plan) {
  const indexes = new Map(sources.map((source, i) => [source.uri, i]));
  const decisions = new Map(plan.map(row => [row.did, row]));
  return Array.from(evidence, ([did, refs]) => {
    const row = decisions.get(did);
    const action = !row ? 'excluded' : row.action === 'hold' ? 'held' : row.action === 'create' ? 'create' : 'blocked';
    const reason = !row ? (did === active.accountDid ? 'Your account' : 'On the allowlist') :
      row.action === 'owned' ? 'Managed by automod' : row.action === 'existing' ? row.reason ?? (row.moderation ? 'Existing mute' : 'Existing individual block') : row.reason;
    return { did, action, ...(row?.moderation && { moderation: row.moderation }), reason, sources: refs.map(ref => indexes.get(ref.uri)) };
  });
}

async function inspectPreview(review, filter = 'all', page) {
  if (!review.rows) throw new Error('Preview the import again to inspect the accounts.');
  const subject = filters.includes(filter) ? undefined : await resolveAccount(filter);
  const rows = filter === 'all' ? review.rows : review.rows.filter(row =>
    subject ? row.did === subject : filter === 'overlap' ? row.sources.length > 1 : row.action === filter);
  const range = pageRange(rows.length, page);
  return { previewId: review.id, filter, subject, range,
    members: rows.slice(range.start, range.end).map(({ sources, ...row }) =>
      ({ ...row, lists: sources.map(i => review.sources[i].list) })) };
}

function savedReview(accounts, did, id, revision) {
  const review = accounts.importReview(did);
  if (!review || review.id !== id) throw new Error('Preview the import again.');
  if (review.editRevision !== revision) throw new Error('Rules have changed. Preview the import again.');
  return review;
}

function coveragePage(results, page, snapshotId) {
  return results.map(result => {
    const ranges = {};
    for (const field of ['missing', 'held', 'excluded']) {
      const range = ranges[field] = pageRange(result[field].length, page);
      result[field] = result[field].slice(range.start, range.end);
    }
    return { ...result, ranges, ...(snapshotId && { snapshotId }) };
  });
}

export async function runImports({ args, active, accounts, state, save, pds, revision, editRevision, checkConfig }) {
  const [, action, ...inputs] = args;
  const did = active.accountDid;
  const name = inputs[0];
  if (action === 'inspect') return inspectPreview(savedReview(accounts, did, name, editRevision), inputs[1], inputs[2]);
  if (action === 'coverage' && inputs[2]) {
    const id = inputs[2].slice(9);
    const results = accounts.inspection(did, 'coverage', id).filter(result => result.list === inputs[1]);
    if (!results.length) throw new Error('Choose a list from this inspection.');
    return coveragePage(results, name, id);
  }
  const sources = accounts.imports(did);
  if (!action) return sources.map(source => ({ ...summary(source), ...selection(active.lists?.find(list => list.name === source.list)?.action) }));
  if (action === 'discover') {
    const own = await ownLists(pds, false);
    return [...own.values()].map(({ uri, name }) => ({ uri, name, imported: sources.find(row => row.uri === uri)?.list }));
  }
  if (action === 'sync') return syncMirrors(active, pds, sources, state, save, name);
  if (action === 'verify' || action === 'coverage') {
    const list = action === 'verify' ? name : inputs[1];
    const selected = sources.filter(item => !list || item.list === list);
    if (list && !selected.length) throw new Error('Unknown import.');
    const results = await coverage(selected, active, state, await pds.snapshot(), pds);
    if (action === 'verify') return results;
    const snapshotId = results.some(result => ['missing', 'held', 'excluded'].some(key => result[key].length > 25))
      ? accounts.rememberInspection(did, 'coverage', results) : undefined;
    return coveragePage(results, name, snapshotId);
  }
  if (['disconnect', 'remove', 'skip', 'restore', 'exceptions'].includes(action)) {
    const item = sources.find(item => item.list === name);
    if (!item) throw new Error('Unknown import.');
    const target = inputs[1];
    const exceptions = new Set(item.exceptions);
    if (action === 'exceptions') {
      const range = pageRange(exceptions.size, target);
      return { list: name, range, subjects: [...exceptions].slice(range.start, range.end) };
    }
    if (action === 'disconnect') {
      if (item.mode !== 'mirror') throw new Error('This list is already a snapshot.');
      item.mode = 'snapshot';
      item.exceptions = item.subjects.filter(subject => exceptions.has(subject));
      delete item.error;
    } else if (action === 'skip') {
      if (!item.subjects.includes(target)) throw new Error('This account is not on the imported list.');
      exceptions.add(target);
      item.exceptions = [...exceptions];
    } else if (action === 'restore') {
      if (!exceptions.delete(target)) throw new Error('This account is not skipped for this import.');
      item.exceptions = [...exceptions];
    } else {
      if (item.mode !== 'snapshot') throw new Error('Disconnect the mirror before editing its imported members.');
      item.subjects = item.subjects.filter(subject => subject !== target);
      exceptions.delete(target);
      item.exceptions = [...exceptions];
    }
    if (action === 'skip' || action === 'remove') {
      withdrawApprovalEvidence(state.previews, (ref, did) => ref.uri === item.uri && did === target);
    }
    state.importChanges = [item];
    await save();
    return summary(item);
  }

  const enabled = name !== 'disabled';
  if (!enabled) inputs.shift();
  const requested = actions.includes(inputs[0]) ? inputs.shift() : undefined;
  const review = idPattern.test(inputs[0]) ? savedReview(accounts, did, inputs[0], editRevision) :
    await prepare(inputs, active, pds, sources, editRevision);
  if (requested) review.moderation = requested;
  const exceptions = new Set(inputs[1] === 'except' ? inputs.slice(2) : []);
  const unknown = new Set(exceptions);
  const additions = review.sources.map(source => {
    const skipped = source.subjects.filter(subject => exceptions.has(subject));
    for (const subject of skipped) unknown.delete(subject);
    // A skipped person may appear on another selected mirror in a future sync.
    return { ...source, mode: action === 'mirror' ? 'mirror' : 'snapshot',
      exceptions: action === 'mirror' ? [...exceptions] : skipped };
  });
  if (unknown.size) throw new Error('Only accounts in this preview can be skipped.');
  const report = { ...selection(review.moderation), lists: (action === 'preview' ? review.sources : additions).map(summary),
    skipped: review.skipped, exceptions: exceptions.size };
  if (!review.sources.length) {
    if (action === 'preview') {
      state.importReview = null;
      await save();
    }
    return report;
  }
  const lists = additions.map(({ list }) => ({ name: list, ...selection(review.moderation), enabled, subjects: [], includes: [] }));
  const policy = policyOf({ ...active, lists: [...(active.lists ?? []), ...lists] });
  const evidence = await matches({ lists, rules: [] }, undefined,
    { submissions: importedMemberships(additions), includeDisabled: true });
  const desired = eligibleTargets(active, evidence);
  const snapshot = await pds.snapshot();
  const ledger = action === 'preview' || !enabled ? structuredClone(state) : state;
  const plan = await planActions(pds, ledger, snapshot, desired, evidence, { only: true });
  const creates = plan.filter(row => row.action === 'create');
  const existing = plan.filter(row => row.action === 'existing' || row.action === 'owned').length;
  Object.assign(report, { unique: evidence.size, overlapping: [...evidence.values()].filter(refs => refs.length > 1).length,
    excluded: evidence.size - desired.size, existing, held: plan.length - creates.length - existing, creates: creates.length });
  if (action === 'preview') {
    review.rows = previewRows(active, review.sources, evidence, plan);
    state.importReview = review;
    await save();
    return { ...report, previewId: review.id, editRevision, accounts: await inspectPreview(review) };
  }

  await checkConfig();
  const nextRevision = editorRevision(revision, policy);
  // Adding independent lists cannot change the approved targets of another
  // job. Preserve running approvals but invalidate stale editor previews.
  state.previews = Object.fromEntries(Object.entries(state.previews)
    .filter(([, job]) => job.runId && job.editRevision === editRevision)
    .map(([id, job]) => [id, { ...job, editRevision: nextRevision }]));
  if (enabled && creates.length) {
    const job = capture(creates, policyRevision(policy));
    Object.assign(job, { editRevision: nextRevision, runId: randomUUID(), startedAt: job.at });
    state.previews[job.id] = job;
    report.runId = job.runId;
    report.jobId = job.id;
  }
  state.activePolicy = policy;
  state.syncLists = policy.lists;
  state.importChanges = additions;
  state.importReview = null;
  await save();
  return { ...report, mode: action, enabled, queued: enabled ? creates.length : 0,
    policy: { ...policy, revision: nextRevision } };
}

// A source may change before a queued import runs. Only narrow the frozen
// batch, leaving new members to the next normal rule check.
export function currentImportPlan(plan, sources) {
  const index = new Map(sources.map(source => [source.uri, new Set(included(source))]));
  return narrowApprovedPlan(plan, (ref, did) => !ref.uri || index.get(ref.uri)?.has(did));
}
