import { muteOwnedByList, planActions, planMutes } from './moderation.mjs';
import { decision, muteName } from './actions.mjs';
import { randomUUID } from 'node:crypto';
import { eligibleTargets, matches } from './pds.mjs';
import { policyOf, revisionOf } from './policy.mjs';
import { reconcile, recordEvent } from './reconcile.mjs';
import { destinations } from './lists.mjs';
import { pageRange } from './history.mjs';

export const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const fileRuleActions = ['preview', 'activate', 'snapshot'];
export const plainRuleActions = ['show', 'active', 'status'];

export function validRuleArgs(args) {
  const [, action, argument] = args;
  return (args.length === 4 && ['preview', 'snapshot'].includes(action) && typeof args[3] === 'string' &&
    args[3].startsWith('rule=') && !!args[3].slice(5).trim()) ||
    (args.length === 2 && plainRuleActions.includes(action)) ||
    (args.length === 3 && ((fileRuleActions.includes(action) && action !== 'snapshot') ||
      (['once', 'queue', 'discard'].includes(action) && idPattern.test(argument))));
}

// Resolve only the chosen rule. Lists still supply defaults and routing, but
// neither manual membership nor external submissions belong in this batch.
export function singleRuleDraft(draft, name, active) {
  const rules = Array.isArray(draft?.rules) && draft.rules.filter(rule =>
    typeof rule?.name === 'string' && rule.name.trim() === name);
  if (!rules || rules.length !== 1) throw new Error('Choose exactly one rule with that name.');
  if (draft.lists !== undefined && !Array.isArray(draft.lists)) throw new Error('Expected an array of lists.');
  return { ...draft, allow: draft.allow === undefined ? active.allow : draft.allow, rules,
    lists: (draft.lists ?? []).map(list => ({ ...list, subjects: [] })) };
}

export function policyRevision(policy) {
  return revisionOf(JSON.stringify(policyOf(policy)));
}

export function editorRevision(configRevision, policy) {
  return revisionOf(JSON.stringify([configRevision, policy]));
}

export async function inspect(policy, pds, state, { prune = false, excluded = false, submissions, allowPartial = false, loadMatches, signal } = {}) {
  const unavailable = [];
  const evidence = await matches(policy, undefined, {
    submissions, signal, scan: pds.scan, onUnavailable: allowPartial ? source => unavailable.push(source) : undefined,
  });
  const desired = eligibleTargets(policy, evidence);
  if (loadMatches) Object.assign(state, loadMatches([...desired.keys()]));
  const deferred = [];
  if (unavailable.length) {
    // A missing post may contain any account. An addition can proceed if
    // including all missing sources would leave its moderation action equal.
    const possible = unavailable.map(({ moderation }) => ({ moderation }));
    for (const [did, rules] of desired) {
      const known = evidence.get(did);
      if (decision(known) === decision([...known, ...possible])) continue;
      deferred.push({ action: 'hold', did, rules: [...rules], evidence: known,
        reason: 'Missing post data could change the moderation action' });
      desired.delete(did);
    }
  }
  if (pds.scan) pds.scan.metrics.accounts = desired.size;
  signal?.throwIfAborted();
  const snapshot = await pds.snapshot();
  pds.scan?.phase('planning');
  const plan = (await planActions(pds, state, snapshot, desired, evidence, { prune: prune && !unavailable.length }))
    .filter(row => !(excluded && evidence.has(row.did) && !desired.has(row.did)))
    .map(row => ({ ...row, evidence: evidence.get(row.did) }));
  if (excluded) {
    for (const [did, references] of evidence) {
      if (!desired.has(did)) plan.push({
        did, action: 'allowed', rules: [...new Set(references.map(item => item.rule))], evidence: references,
        reason: did === policy.accountDid ? 'Your account' : 'On the allowlist',
      });
    }
  }
  return { snapshot, plan: [...plan, ...deferred], unavailable };
}

export function capture(plan, revision) {
  return { id: randomUUID(), revision, at: new Date().toISOString(), plan };
}

export async function inspectList(policy, name, submissions, pds, state, page) {
  const unavailable = [];
  const all = await matches(policy, undefined, { submissions, includeDisabled: true,
    onUnavailable: source => unavailable.push(source) });
  const active = destinations(policy.lists, false);
  const unknown = unavailable.filter(ref => !ref.source || active.get(ref.source).size);
  const uncertainBlock = unknown.some(ref => ref.moderation === 'block');
  const uncertainMute = unknown.some(ref => ref.moderation !== 'block');
  const snapshot = await pds.snapshot();
  const members = [];
  const muteTargets = new Map();
  const plan = [];
  const allowed = new Set(policy.allow);
  for (const [did, evidence] of all) {
    if (!evidence.some(ref => ref.list === name)) continue;
    const sources = evidence.filter(ref => !ref.list || active.get(ref.source).has(ref.list));
    const blockSource = ref => (ref.moderation ?? 'block') === 'block';
    const sharedBlock = sources.some(ref => ref.list !== name && blockSource(ref));
    const otherMutes = sources.filter(ref => ref.list !== name && !blockSource(ref));
    const sharedMute = otherMutes.length > 0;
    const lists = [...new Set(evidence.map(ref => ref.list).filter(Boolean))];
    const entry = state.entries[did];
    const managed = entry?.provenance?.evidence?.some(ref => ref.list === name && blockSource(ref));
    const excluded = did === policy.accountDid || allowed.has(did);
    let release = false;
    if (managed && !sharedBlock && !uncertainBlock && !excluded) {
      const [row] = reconcile(pds, state, snapshot, new Map(), false, did);
      if (row?.action === 'delete') {
        plan.push(row);
        release = true;
      }
    }
    const mute = state.mutes?.[did];
    const managesMute = mute?.kind === 'owned' && muteOwnedByList(mute, name);
    if (!uncertainMute && !excluded && managesMute) {
      muteTargets.set(did, { ...mute, otherMutes });
    }
    const deferred = (managed && !sharedBlock && uncertainBlock) || (managesMute && uncertainMute);
    members.push({ did, lists, evidence, ...(deferred && { deferred }), shared: sharedBlock || sharedMute, excluded, release, ...(mute && { mute }),
      status: state.entries[did]?.kind ?? (snapshot.subjects.has(did) ? 'external' : 'unblocked') });
  }
  const byDid = new Map(members.map(item => [item.did, item]));
  for (const row of await planMutes(pds, state, snapshot, muteTargets, { release: true, releaseList: name, allowPartial: true })) {
    const member = byDid.get(row.did);
    if (row.action === 'hold') member.muteWarning = row.reason;
    if (row.action !== 'delete') continue;
    plan.push(row);
    member.releaseMute = true;
    if (row.after) member.remainingMute = muteName(row.after);
  }
  const revision = revisionOf(JSON.stringify(plan.map(({ did, moderation, before, after }) => moderation
    ? [did, moderation, before, after, state.mutes[did].provenance.run]
    : [did, state.entries[did].key, state.entries[did].cid])));
  const deferredMutes = members.filter(member => member.muteWarning).length;
  const report = { name, members, revision, releasable: plan.length, ...(deferredMutes && { deferredMutes }), ...(unavailable.length && { unavailable }) };
  if (page !== undefined) membershipPage(report, page);
  return { snapshot, plan, report };
}

export function membershipPage(report, page) {
  report.range = pageRange(report.members.length, page);
  report.members.sort((a, b) => a.did < b.did ? -1 : a.did > b.did ? 1 : 0);
  report.members = report.members.slice(report.range.start, report.range.end);
  return report;
}

// Keep the approved action only if the surviving evidence still calls for it.
export function narrowApprovedPlan(plan, retained) {
  return plan.flatMap(row => {
    if (!row.evidence?.length) return [row];
    const evidence = row.evidence.filter(ref => retained(ref, row.did));
    if (evidence.length === row.evidence.length) return [row];
    if (!evidence.length || decision(evidence) !== (row.moderation ?? 'block')) return [];
    return [{ ...row, evidence, rules: [...new Set(evidence.map(ref => ref.rule))] }];
  });
}

export function withdrawApprovalEvidence(previews, withdrawn) {
  for (const [id, job] of Object.entries(previews ?? {})) {
    if (!job.plan.some(row => row.evidence?.some(ref => withdrawn(ref, row.did)))) continue;
    if (job.runId) job.plan = narrowApprovedPlan(job.plan, (ref, did) => !withdrawn(ref, did));
    else delete previews[id];
  }
}

// A confirmed create stays finished even if it has since been released or pruned.
// The event was committed atomically with ownership, including after a lost response.
export function remainingCandidates(preview, events) {
  const completed = new Set(events.filter(event => event.action === 'blocked').map(event => event.did));
  for (const event of events) if (event.action === 'muted') completed.add(event.did);
  return preview.plan.filter(row => !completed.has(row.did));
}

export function reviewedPlan(review, pds, state, snapshot) {
  const selected = new Map(review.plan.filter(row => row.action === 'create').map(row => [row.did, row]));
  for (const row of selected.values()) {
    if (decision(row.evidence ?? []) !== (row.moderation ?? 'block')) {
      throw new Error('Moderation action no longer matches the preview. Preview again.');
    }
  }
  const desired = new Map([...selected].map(([did, row]) => [did, new Set(row.rules)]));
  // Recheck the approved accounts against the current repository and holds.
  const evidence = new Map([...selected].map(([did, row]) => [did, row.evidence]));
  return planActions(pds, state, snapshot, desired, evidence, { only: true });
}

export function releasePlan(pds, state, snapshot, did) {
  const plan = reconcile(pds, state, snapshot, new Map(), false, did);
  const entry = state.entries[did];
  if (entry?.kind !== 'creating') return plan;
  // Never retry the write. Keep the intent to identify its exact record
  // if it lands after the snapshot, even after restarting the worker.
  const reason = 'Released by the user';
  state.entries[did] = { kind: 'held', reason, rules: entry.rules ?? [],
    ...(!entry.rejected && { pendingCreate: entry }) };
  recordEvent(state, 'held', did, { ...entry, reason });
  return [{ action: 'hold', did, reason, rules: entry.rules ?? [] }];
}

export function undoPlan(runId, pds, state, snapshot, events = state.history ?? []) {
  const candidates = new Map(events.filter(event => event.action === 'blocked' &&
    event.provenance?.run === runId).map(event => [event.did, event]));
  for (const [did, entry] of Object.entries(state.entries)) {
    if (entry.kind === 'creating' && entry.provenance?.run === runId && !candidates.has(did)) {
      candidates.set(did, { uri: pds.uri(entry.key) });
    }
  }
  if (!candidates.size) throw new Error('This run has no recorded block creates.');

  return [...candidates].flatMap(([did, event]) => {
    const entry = state.entries[did];
    if (entry?.provenance?.run !== runId || pds.uri(entry.key) !== event.uri ||
        (event.cid !== undefined && entry.cid !== event.cid)) {
      return [{ action: 'skipped', did, reason: 'The exact block is no longer owned by this run' }];
    }
    const plan = releasePlan(pds, state, snapshot, did);
    return plan.length ? plan : [{ action: 'skipped', did, reason: 'The original create is pending' }];
  });
}

// A one-time approval can come from an unsaved policy. Never add candidates
// when rebasing it. Only remove permissions explicitly withdrawn by this edit.
export function retainApprovals(previews, previous, next, from, to) {
  function selectors(policy) {
    const keys = new Set();
    const defaults = new Map(policy.lists?.map(list => [list.name, list.action]));
    for (const rule of policy.rules) {
      for (const value of [...(rule.subjects ?? []), ...(rule.likesOf ?? [])]) {
        keys.add(JSON.stringify([rule.list, value, rule.action ?? defaults.get(rule.list) ?? 'block']));
      }
    }
    for (const list of policy.lists ?? []) {
      for (const did of list.subjects) keys.add(JSON.stringify([list.name, did, 'manual', list.action ?? 'block']));
    }
    return keys;
  }
  const removed = selectors(previous);
  for (const key of selectors(next)) removed.delete(key);
  const allow = new Set(next.allow);
  const before = destinations(previous.lists ?? [], false);
  const after = destinations(next.lists ?? [], false);

  const defaults = policy => new Map(policy.lists?.map(list => [list.name, list.action ?? 'block']));
  const oldActions = defaults(previous), newActions = defaults(next);
  function retained(ref, did) {
    if (ref.list) {
      // Preserve list names that only exist in the one-time preview.
      for (const name of [ref.source, ref.list]) {
        if (after.has(name) ? !after.get(name).size : before.has(name)) return false;
      }
      if (before.get(ref.source)?.has(ref.list) && !after.get(ref.source)?.has(ref.list)) return false;
    }
    if (ref.kind && oldActions.has(ref.source) && oldActions.get(ref.source) !== newActions.get(ref.source)) return false;
    if (ref.kind === 'manual') return !removed.has(JSON.stringify([ref.source, did, 'manual', ref.moderation ?? 'block']));
    return !!ref.kind || !removed.has(JSON.stringify([ref.source, ref.post ?? did, ref.moderation ?? 'block']));
  }

  const kept = {};
  for (const [id, job] of Object.entries(previews)) {
    if (!job.runId || job.editRevision !== from) continue;
    const plan = narrowApprovedPlan(job.plan.filter(row => !allow.has(row.did)), retained);
    if (plan.length || !job.plan.length) kept[id] = { ...job, plan, editRevision: to };
  }
  return kept;
}
