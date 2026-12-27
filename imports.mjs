import { randomUUID } from 'node:crypto';
import { validListName } from './lists.mjs';
import { eligibleTargets, matches } from './pds.mjs';
import { policyOf } from './policy.mjs';
import { canonicalList, ownLists, sourceReader } from './public-lists.mjs';
import { reconcile } from './reconcile.mjs';
import { capture, editorRevision, idPattern, policyRevision } from './review.mjs';

export function validImportArgs(args) {
  const [, action, ...inputs] = args;
  if (!args.every(value => typeof value === 'string')) return false;
  if (!action) return args.length === 1;
  if (action === 'discover') return !inputs.length;
  if (['sync', 'verify'].includes(action)) return !inputs.length || (inputs.length === 1 && validListName(inputs[0]));
  if (action === 'disconnect') return inputs.length === 1 && validListName(inputs[0]);
  if (action === 'remove') return inputs.length === 2 && validListName(inputs[0]) && /^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(inputs[1]);
  if (!['preview', 'snapshot', 'mirror'].includes(action)) return false;
  if (action !== 'preview' && inputs[0] === 'disabled') inputs.shift();
  return inputs.length === 1 && (inputs[0] === 'all' || action !== 'preview' && idPattern.test(inputs[0])) ||
    inputs.length > 0 && inputs.every(value => /^(https:\/\/bsky\.app\/profile\/|at:\/\/)/.test(value));
}

export function importedMemberships(sources) {
  return sources.flatMap(({ list, uri, subjects, mode }) => subjects.map(did => ({ list, uri, did, mode })));
}

function summary({ subjects, ...source }) {
  return { ...source, count: subjects.length };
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

function coverage(sources, active, state, snapshot) {
  const allowed = new Set([active.accountDid, ...active.allow]);
  return sources.map(source => {
    const missing = [];
    const held = [];
    const excluded = [];
    let blocked = 0;
    for (const did of source.subjects) {
      if (allowed.has(did)) excluded.push(did);
      else if (snapshot.subjects.has(did)) blocked++;
      else if (state.entries[did]?.kind === 'held') held.push(did);
      else missing.push(did);
    }
    return { ...summary(source), blocked, excluded, held, missing,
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
      const [next] = await read(source.uri);
      const old = new Set(source.subjects);
      const fresh = new Set(next.subjects);
      added = next.subjects.filter(did => !old.has(did)).length;
      removed = source.subjects.filter(did => !fresh.has(did)).length;
      Object.assign(updated, next, { syncedAt: updated.checkedAt });
      delete updated.error;
    } catch (error) {
      updated.error = error.message;
    }
    state.importChanges = [updated];
    await save();
    results.push({ ...summary(updated), added, removed });
  }
  if (name && !results.length) throw new Error('Choose a mirrored list.');
  return results;
}

export async function runImports({ args, active, accounts, state, save, pds, revision, editRevision, checkConfig }) {
  const [, action, ...inputs] = args;
  const did = active.accountDid;
  const sources = accounts.imports(did);
  const name = inputs[0];
  if (!action) return sources.map(summary);
  if (action === 'discover') {
    const own = await ownLists(pds, false);
    return [...own.values()].map(({ uri, name }) => ({ uri, name, imported: sources.find(row => row.uri === uri)?.list }));
  }
  if (action === 'sync') return syncMirrors(active, pds, sources, state, save, name);
  if (action === 'verify') {
    const selected = sources.filter(item => !name || item.list === name);
    if (name && !selected.length) throw new Error('Unknown import.');
    return coverage(selected, active, state, await pds.snapshot());
  }
  if (action === 'disconnect' || action === 'remove') {
    const item = sources.find(item => item.list === name);
    if (!item) throw new Error('Unknown import.');
    if (action === 'disconnect') {
      if (item.mode !== 'mirror') throw new Error('This list is already a snapshot.');
      item.mode = 'snapshot';
      delete item.error;
    } else {
      if (item.mode !== 'snapshot') throw new Error('Disconnect the mirror before editing its imported members.');
      item.subjects = item.subjects.filter(subject => subject !== inputs[1]);
    }
    state.importChanges = [item];
    await save();
    return summary(item);
  }

  const enabled = name !== 'disabled';
  if (!enabled) inputs.shift();
  const review = idPattern.test(inputs[0]) ? accounts.importReview(did) :
    await prepare(inputs, active, pds, sources, editRevision);
  if (!review || idPattern.test(inputs[0]) && review.id !== inputs[0]) throw new Error('Preview the import again.');
  if (review.editRevision !== editRevision) throw new Error('Rules have changed. Preview the import again.');
  const report = { lists: review.sources.map(summary), skipped: review.skipped };
  if (!review.sources.length) return report;

  const additions = review.sources.map(source => ({ ...source, mode: action === 'mirror' ? 'mirror' : 'snapshot' }));
  const lists = additions.map(({ list }) => ({ name: list, enabled, subjects: [], includes: [] }));
  const policy = policyOf({ ...active, lists: [...(active.lists ?? []), ...lists] });
  const evidence = await matches({ lists, rules: [] }, undefined,
    { submissions: importedMemberships(additions), includeDisabled: true });
  const desired = eligibleTargets(active, evidence);
  const snapshot = await pds.snapshot();
  const ledger = action === 'preview' || !enabled ? structuredClone(state) : state;
  const plan = reconcile(pds, ledger, snapshot, desired, false, undefined, [...desired.keys()])
    .map(row => ({ ...row, evidence: evidence.get(row.did) }));
  const creates = plan.filter(row => row.action === 'create');
  const existing = plan.filter(row => row.action === 'existing' || row.action === 'owned').length;
  Object.assign(report, { unique: evidence.size, overlapping: [...evidence.values()].filter(refs => refs.length > 1).length,
    excluded: evidence.size - desired.size, existing, held: plan.length - creates.length - existing, creates: creates.length });
  if (action === 'preview') {
    state.importReview = review;
    await save();
    return { ...report, previewId: review.id, editRevision };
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
    Object.assign(job, { editRevision: nextRevision, runId: randomUUID(), startedAt: job.at, importBatch: true });
    state.previews[job.id] = job;
    report.runId = job.runId;
    report.jobId = job.id;
  }
  state.activePolicy = policy;
  state.syncLists = policy.lists;
  state.importChanges = additions;
  state.importReview = null;
  await save();
  return { ...report, mode: action, enabled, queued: enabled ? creates.length : 0 };
}

// A source may change before a queued import runs. Only narrow the frozen
// batch, leaving new members to the next normal rule check.
export function currentImportPlan(plan, sources) {
  const index = new Map(sources.map(source => [source.uri, new Set(source.subjects)]));
  return plan.flatMap(row => {
    const evidence = row.evidence.filter(ref => index.get(ref.uri)?.has(row.did));
    return evidence.length ? [{ ...row, evidence, rules: [...new Set(evidence.map(ref => ref.rule))] }] : [];
  });
}
