import { randomUUID } from 'node:crypto';
import { eligibleTargets, matches } from './pds.mjs';
import { policyOf, revisionOf } from './policy.mjs';
import { reconcile } from './reconcile.mjs';

export const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const fileRuleActions = ['preview', 'activate'];
export const plainRuleActions = ['show', 'active', 'status'];

export function validRuleArgs(args) {
  const [, action, argument] = args;
  return (args.length === 2 && plainRuleActions.includes(action)) ||
    (args.length === 3 && (fileRuleActions.includes(action) ||
      (['once', 'discard'].includes(action) && idPattern.test(argument))));
}

export function policyRevision(policy) {
  return revisionOf(JSON.stringify(policyOf(policy)));
}

export function editorRevision(configRevision, policy) {
  return revisionOf(JSON.stringify([configRevision, policy]));
}

export async function inspect(policy, pds, state, { prune = false, excluded = false } = {}) {
  const evidence = await matches(policy);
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
    const plan = reconcile(pds, state, snapshot, new Map(), false, did);
    return plan.length ? plan : [{ action: 'skipped', did, reason: 'The original create is pending' }];
  });
}
