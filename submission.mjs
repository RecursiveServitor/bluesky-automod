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
  const writes = new Set((state.history ?? []).filter(event =>
    event.action === (moderation === 'block' ? 'blocked' : 'muted') &&
    event.provenance?.run === run.id).map(event => event.did));
  const outcomes = new Map(plan.map(row => [row.did, row]));
  let alreadyBlocked = 0, alreadyMuted = 0, held = 0, excluded = 0;
  for (const did of dids) {
    if (writes.has(did)) continue;
    const row = outcomes.get(did);
    if (!row) excluded++;
    else if (!['owned', 'existing'].includes(row.action)) held++;
    else if (moderation === 'block' || row.reason === 'Already blocked') alreadyBlocked++;
    else alreadyMuted++;
  }
  return {
    runId: run.id, received: dids.length, alreadyBlocked, held, excluded,
    ...(moderation === 'block' ? { created: writes.size } : { action: moderation, muted: writes.size, alreadyMuted }),
  };
}
