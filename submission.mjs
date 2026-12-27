import { didPattern } from './pds.mjs';
import { revisionOf } from './policy.mjs';
import { reconcile } from './reconcile.mjs';

export class SubmissionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function readSubmission(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !Object.keys(body).every(key => key === 'dids' || key === 'requestId') ||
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
    dids,
    digest: revisionOf(JSON.stringify(dids)),
    key: body.requestId === undefined ? undefined : revisionOf(body.requestId),
  };
}

export function submittedPlan(active, dids, pds, state, snapshot, rule = 'Daemon submission') {
  const allow = new Set([active.accountDid, ...active.allow]);
  const eligible = dids.filter(did => !allow.has(did));
  const desired = new Map(eligible.map(did => [did, new Set([rule])]));
  const plan = reconcile(pds, state, snapshot, desired, false, undefined, eligible);
  for (const row of plan) {
    if (row.action === 'existing') state.entries[row.did].submitted = true;
  }
  return plan;
}

export function submissionReceipt(run, dids, plan, state) {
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
