import { didPattern } from './pds.mjs';
import { revisionOf } from './policy.mjs';
import { validAction } from './actions.mjs';
import { planActions } from './moderation.mjs';

export class SubmissionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function readSubmission(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !Object.keys(body).every(key => ['dids', 'requestId', 'action'].includes(key)) || !validAction(body.action) ||
      !Array.isArray(body.dids) ||
      !body.dids.every(did => typeof did === 'string' && did.length <= 2048 && didPattern.test(did))) {
    throw new SubmissionError(400, 'Send an array of DIDs in the dids field.');
  }
  if (body.requestId !== undefined && (typeof body.requestId !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(body.requestId))) {
    throw new SubmissionError(400, 'Use 1 to 128 letters, digits, dots, underscores, colons, or hyphens for requestId.');
  }
  const dids = [...new Set(body.dids)].sort();
  return {
    dids, action: body.action,
    digest: revisionOf(JSON.stringify(body.action ? [body.action, dids] : dids)),
    key: body.requestId === undefined ? undefined : revisionOf(body.requestId),
  };
}

export async function submittedPlan(active, dids, pds, state, snapshot, rule = 'Daemon submission', moderation = 'block') {
  const allow = new Set([active.accountDid, ...active.allow]);
  const eligible = dids.filter(did => !allow.has(did));
  const desired = new Map(eligible.map(did => [did, new Set([rule])]));
  const refs = new Map(eligible.map(did => [did, [{ rule, moderation }]]));
  const plan = await planActions(pds, state, snapshot, desired, refs, { only: true });
  for (const row of plan) {
    if (moderation === 'block' && row.action === 'existing') state.entries[row.did].submitted = true;
  }
  return plan;
}

export function submissionReceipt(run, dids, plan, state, moderation = 'block') {
  if (moderation !== 'block') {
    const muted = new Set((state.history ?? []).filter(e => e.action === 'muted' && e.provenance?.run === run.id).map(e => e.did));
    const remaining = plan.filter(row => !muted.has(row.did));
    const alreadyBlocked = remaining.filter(row => row.reason === 'Already blocked').length;
    return { runId: run.id, action: moderation, received: dids.length, muted: muted.size, alreadyBlocked,
      alreadyMuted: remaining.filter(row => ['owned', 'existing'].includes(row.action)).length - alreadyBlocked,
      held: remaining.filter(row => ['hold', 'create'].includes(row.action)).length, excluded: dids.length - plan.length };
  }
  // Count recovered writes from an interrupted attempt under this same run ID.
  const created = new Set((state.history ?? []).filter(event => event.action === 'blocked' &&
    event.provenance?.run === run.id).map(event => event.did));
  return {
    runId: run.id,
    received: dids.length,
    created: created.size,
    alreadyBlocked: plan.filter(row => ['owned', 'existing'].includes(row.action) && !created.has(row.did)).length,
    held: plan.filter(row => row.action === 'hold' && !created.has(row.did)).length,
    excluded: dids.length - plan.length,
  };
}
