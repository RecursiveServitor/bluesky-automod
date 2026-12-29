import { randomUUID } from 'node:crypto';
import { eligibleTargets, matches } from './pds.mjs';
import { policyOf, revisionOf } from './policy.mjs';
import { reconcile, recordEvent } from './reconcile.mjs';
import { destinations } from './lists.mjs';

export const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const fileRuleActions = ['preview', 'activate'];
export const plainRuleActions = ['show', 'active', 'status'];

export function validRuleArgs(args) {
  const [, action, argument] = args;
  return (args.length === 2 && plainRuleActions.includes(action)) ||
    (args.length === 3 && (fileRuleActions.includes(action) ||
      (['once', 'queue', 'discard'].includes(action) && idPattern.test(argument))));
}

export function policyRevision(policy) {
  return revisionOf(JSON.stringify(policyOf(policy)));
}

export function editorRevision(configRevision, policy) {
  return revisionOf(JSON.stringify([configRevision, policy]));
}

export async function inspect(policy, pds, state, { prune = false, excluded = false, submissions } = {}) {
  const evidence = await matches(policy, undefined, { submissions });
  const desired = eligibleTargets(policy, evidence);
  const snapshot = await pds.snapshot();
  const plan = reconcile(pds, state, snapshot, desired, prune)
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
  return { snapshot, plan };
}

export function capture(plan, revision) {
  return { id: randomUUID(), revision, at: new Date().toISOString(), plan };
}

export async function inspectList(policy, name, submissions, pds, state) {
  const all = await matches(policy, undefined, { submissions, includeDisabled: true });
  const active = destinations(policy.lists, false);
  const snapshot = await pds.snapshot();
  const members = [];
  const plan = [];
  for (const [did, evidence] of all) {
    if (!evidence.some(ref => ref.list === name)) continue;
    const sources = evidence.filter(ref => !ref.list || active.get(ref.source).has(ref.list));
    const shared = sources.some(ref => ref.list !== name);
    const lists = [...new Set(evidence.map(ref => ref.list).filter(Boolean))];
    const entry = state.entries[did];
    const managed = entry?.provenance?.evidence?.some(ref => ref.list);
    const excluded = did === policy.accountDid || policy.allow.includes(did);
    let release = false;
    if (managed && !shared && !excluded) {
      const [row] = reconcile(pds, state, snapshot, new Map(), false, did);
      if (row?.action === 'delete') {
        plan.push(row);
        release = true;
      }
    }
    members.push({ did, lists, evidence, shared, excluded, release,
      status: state.entries[did]?.kind ?? (snapshot.subjects.has(did) ? 'external' : 'unblocked') });
  }
  const revision = revisionOf(JSON.stringify(plan.map(({ did }) => [did, state.entries[did].key, state.entries[did].cid])));
  return { snapshot, plan, report: { name, members, revision, releasable: plan.length } };
}

// A confirmed create stays finished even if it has since been released or pruned.
// The event was committed atomically with ownership, including after a lost response.
export function remainingCandidates(preview, events) {
  const completed = new Set(events.filter(event => event.action === 'blocked').map(event => event.did));
  return preview.plan.filter(row => !completed.has(row.did));
}

export function reviewedPlan(review, pds, state, snapshot) {
  const selected = new Map(review.plan.filter(row => row.action === 'create').map(row => [row.did, row]));
  const desired = new Map([...selected].map(([did, row]) => [did, new Set(row.rules)]));
  // Recheck the approved accounts against the current repository and holds.
  return reconcile(pds, state, snapshot, desired, false, undefined, [...selected.keys()])
    .map(row => ({ ...row, evidence: selected.get(row.did).evidence }));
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
    for (const rule of policy.rules) {
      for (const value of [...(rule.subjects ?? []), ...(rule.likesOf ?? [])]) {
        keys.add(JSON.stringify([rule.list, value]));
      }
    }
    for (const list of policy.lists ?? []) {
      for (const did of list.subjects) keys.add(JSON.stringify([list.name, did, 'manual']));
    }
    return keys;
  }
  const removed = selectors(previous);
  for (const key of selectors(next)) removed.delete(key);
  const allow = new Set(next.allow);
  const before = destinations(previous.lists ?? [], false);
  const after = destinations(next.lists ?? [], false);

  function retained(ref, did) {
    if (ref.list) {
      // Preserve list names that only exist in the one-time preview.
      for (const name of [ref.source, ref.list]) {
        if (after.has(name) ? !after.get(name).size : before.has(name)) return false;
      }
      if (before.get(ref.source)?.has(ref.list) && !after.get(ref.source)?.has(ref.list)) return false;
    }
    if (ref.kind === 'manual') return !removed.has(JSON.stringify([ref.source, did, 'manual']));
    return !!ref.kind || !removed.has(JSON.stringify([ref.source, ref.post ?? did]));
  }

  const kept = {};
  for (const [id, job] of Object.entries(previews)) {
    if (!job.runId || job.editRevision !== from) continue;
    const plan = job.plan.flatMap(row => {
      if (allow.has(row.did)) return [];
      if (!row.evidence?.length) return [row];
      const evidence = row.evidence.filter(ref => retained(ref, row.did));
      if (!evidence.length) return [];
      return [{ ...row, evidence, rules: [...new Set(evidence.map(ref => ref.rule))] }];
    });
    if (plan.length || !job.plan.length) kept[id] = { ...job, plan, editRevision: to };
  }
  return kept;
}
