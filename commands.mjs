import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { didPattern, Pds, profiles, readConfig } from './pds.mjs';
import { normalizePolicy, policyOf, revisionOf } from './policy.mjs';
import { execute, reconcile, recordEvent } from './reconcile.mjs';
import {
  capture, editorRevision, idPattern, inspect, policyRevision, reviewedPlan, undoPlan, validRuleArgs,
} from './review.mjs';
import { readSubmission, SubmissionError, submissionReceipt, submittedPlan } from './submission.mjs';

const usage = `Usage:
  ./automod [--config FILE] plan [--prune]
  ./automod [--config FILE] apply [--prune]
  ./automod [--config FILE] tick
  ./automod [--config FILE] pause|unpause
  ./automod [--config FILE] history [DID]
  ./automod [--config FILE] keep|release|resume DID
  ./automod [--config FILE] undo RUN_ID
  ./automod [--config FILE] submit FILE
  ./automod [--config FILE] profiles DID [DID ...]
  ./automod [--config FILE] rules show|active|status
  ./automod [--config FILE] rules preview|activate FILE
  ./automod [--config FILE] rules once PREVIEW_ID
  ./automod serve [--config FILE] [--port PORT]
  ./automod host --origin HTTPS_ORIGIN [--port PORT] [--interval-seconds SECONDS]
  ./automod remote invite|uninvite DID
  ./automod remote DID COMMAND
`;

export async function runCommand(args, {
  stateDir = process.env.BSKY_AUTOMOD_STATE_DIR,
  makePds = config => new Pds(config),
  emit = value => console.log(JSON.stringify(value)),
  inputText,
  expectedAccount,
} = {}) {
  const { values, positionals } = parseArgs({
    args,
    options: { config: { type: 'string', default: 'rules.json' }, prune: { type: 'boolean' }, help: { type: 'boolean' } },
    allowPositionals: true,
  });
  const [command, argument, input] = positionals;
  if (values.help || !command) {
    console.log(usage.trim());
    return;
  }
  if (!validInvocation(positionals, values.prune)) {
    throw new Error(usage.trim());
  }

  const configPath = await realpath(values.config);
  const original = await readFile(configPath, 'utf8');
  const config = readConfig(JSON.parse(original));
  if (expectedAccount && config.accountDid !== expectedAccount) {
    throw new Error('The rules file has an unexpected account.');
  }
  const revision = revisionOf(original);
  const directory = stateDir;
  if (!directory) throw new Error('Use the ./automod launcher.');
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('The state directory must be owned by you and accessible only to you.');
  }
  const statePath = join(directory, config.accountDid + '.json');
  const state = await readState(statePath, config.accountDid);
  const pds = makePds(config);
  const active = readConfig({ ...config, ...state.activePolicy });
  const activeRevision = policyRevision(active);
  const activePolicy = policyOf(active);
  const editRevision = editorRevision(revision, activePolicy);
  let retiredDraft = state.draftPolicy;
  delete state.draftPolicy;
  delete state.draftReview;
  const save = async () => {
    if (retiredDraft && policyRevision(retiredDraft) !== activeRevision) {
      await writeJson(join(directory, config.accountDid + '.retired-draft.json'), retiredDraft);
    }
    retiredDraft = undefined;
    await writeJson(statePath, state);
  };

  if (command === 'rules') {
    if (argument === 'show' || argument === 'active') {
      emit({ ...activePolicy, revision: editRevision });
      return;
    }
    if (argument === 'status') {
      emit({ activeRevision });
      return;
    }
    if (argument === 'once') {
      const preview = state.previews?.[input];
      if (preview?.editRevision !== editRevision) throw new Error('Rules have changed. Preview the rules again.');
      const snapshot = await pds.snapshot();
      const plan = reviewedPlan(preview, pds, state, snapshot);
      const run = startRun('once', preview.revision);
      // Check the grant first so an owner can authorize and retry the same preview.
      if (plan.some(row => row.action === 'create')) await pds.login(process.env.BSKY_AUTOMOD_APP_PASSWORD);
      delete state.previews[input];
      await runWithStatus(state, run, save, () => applyPlan(pds, state, snapshot, plan, save, emit, run, true));
      return;
    }
    const draft = JSON.parse(input === '-' && inputText !== undefined ? inputText : await readDraft(input));
    if (draft?.revision !== undefined && draft.revision !== editRevision) {
      throw new Error('Rules have changed. Reload the active rules before editing them.');
    }
    const updated = await normalizePolicy(config, draft);
    if (argument === 'preview') {
      const { plan } = await inspect(updated, pds, structuredClone(state), { excluded: true });
      const candidates = plan.filter(row => row.action === 'create');
      let previewId;
      if (candidates.length) {
        const preview = capture(candidates, policyRevision(updated));
        state.previews = Object.fromEntries(Object.entries(state.previews ?? {})
          .filter(([, existing]) => existing.editRevision === editRevision));
        const duplicate = Object.values(state.previews).find(existing => existing.revision === preview.revision &&
          JSON.stringify(existing.plan) === JSON.stringify(candidates));
        previewId = duplicate?.id ?? preview.id;
        if (!duplicate) {
          state.previews[preview.id] = { ...preview, editRevision };
          await save();
        }
      }
      emit({ policy: policyOf(updated, editRevision), plan, previewId });
    } else {
      if (revisionOf(await readFile(configPath, 'utf8')) !== revision) {
        throw new Error('Rules have changed. Reload them before saving.');
      }
      const policy = policyOf(updated);
      if (policyRevision(policy) !== activeRevision) delete state.previews;
      state.activePolicy = policy;
      await save();
      emit({ ...policy, revision: editorRevision(revision, policy) });
    }
    return;
  }

  if (command === 'profiles') {
    emit(await profiles(positionals.slice(1)));
    return;
  }

  if (command === 'submit') {
    const body = JSON.parse(argument === '-' && inputText !== undefined ? inputText : await readDraft(argument));
    const { dids, digest, key } = readSubmission(body);
    const previous = state.submissions?.[key];
    if (previous && previous.digest !== digest) {
      throw new SubmissionError(409, 'This requestId was already used for a different set of DIDs.');
    }
    if (previous?.receipt) {
      emit(previous.receipt);
      return;
    }
    if (state.paused) throw new SubmissionError(409, 'Automation is paused.');
    const run = startRun('submit', activeRevision);
    if (previous) run.id = previous.runId;
    if (key) (state.submissions ??= {})[key] = { digest, runId: run.id };
    let receipt;
    await runWithStatus(state, run, save, async () => {
      const snapshot = await pds.snapshot();
      const plan = submittedPlan(active, dids, pds, state, snapshot);
      await applyPlan(pds, state, snapshot, plan, save, () => {}, run);
      receipt = submissionReceipt(run, dids, plan, state);
      if (key) state.submissions[key].receipt = receipt;
    });
    emit(receipt);
    return;
  }

  if (command === 'history') {
    const entries = Object.entries(state.entries).filter(([did]) => !argument || did === argument);
    emit({
      account: state.account,
      paused: state.paused ?? false,
      lastRun: state.lastRun?.status === 'running' ? { ...state.lastRun, status: 'interrupted' } : state.lastRun,
      entries: entries.map(([did, entry]) => ({
        did, ...entry, ...(entry.key ? { uri: pds.uri(entry.key) } : {}),
      })),
      events: (state.history ?? []).filter(event => !argument || event.did === argument).reverse(),
    });
    return;
  }

  if (command === 'keep' || command === 'resume') {
    const entry = state.entries[argument];
    if (command === 'keep') {
      if (!['owned', 'external'].includes(entry?.kind)) throw new Error('There is no confirmed block to keep.');
      state.entries[argument] = { kind: 'held', reason: 'Explicitly kept by the user', rules: entry.rules ?? [] };
    } else {
      if (entry?.kind !== 'held') throw new Error('This account has no hold to clear.');
      delete state.entries[argument];
    }
    recordEvent(state, command === 'keep' ? 'kept' : 'resumed', argument, entry);
    await save();
    emit({ action: command, did: argument });
    return;
  }

  if (command === 'pause' || command === 'unpause') {
    state.paused = command === 'pause';
    await save();
    emit({ paused: state.paused });
    return;
  }

  if (command === 'tick' && state.paused) {
    emit({ action: 'skipped', reason: 'Scheduled runs are paused' });
    return;
  }

  if (command === 'release') {
    const entry = state.entries[argument];
    if (entry?.kind === 'held' && entry.reason === 'Released by the user') {
      emit({ action: 'hold', did: argument, reason: entry.reason });
      return;
    }
    if (!['creating', 'owned', 'deleting'].includes(entry?.kind)) {
      throw new Error('There is no tool-owned or pending block to release.');
    }
    const snapshot = await pds.snapshot();
    const plan = reconcile(pds, state, snapshot, new Map(), false, argument);
    await applyPlan(pds, state, snapshot, plan, save, emit);
    return;
  }

  if (command === 'undo') {
    const snapshot = await pds.snapshot();
    const plan = undoPlan(argument, pds, state, snapshot);
    await applyPlan(pds, state, snapshot, plan, save, emit);
    return;
  }

  if (command === 'plan') {
    const { plan } = await inspect(active, pds, state, { prune: values.prune });
    for (const item of plan) emit(item);
    return;
  }

  const run = startRun(command, activeRevision);
  // Retire the approval checkpoint written by the previous scheduled-run limit.
  delete state.pendingBatch;
  await runWithStatus(state, run, save, async () => {
    const { snapshot, plan } = await inspect(active, pds, state, { prune: values.prune });
    await applyPlan(pds, state, snapshot, plan, save, emit, run);
  });
}

function startRun(kind, revision) {
  return { id: randomUUID(), startedAt: new Date().toISOString(), status: 'running', kind, revision };
}

async function runWithStatus(state, run, save, work) {
  state.lastRun = run;
  await save();
  try {
    await work();
    run.status = 'complete';
  } catch (error) {
    run.status = 'failed';
    run.error = error.message;
    throw error;
  } finally {
    run.finishedAt = new Date().toISOString();
    await save();
  }
}

function validInvocation(args, prune) {
  const [command, argument] = args;
  const count = args.length;
  if (prune && !['plan', 'apply'].includes(command)) return false;
  if (command === 'rules') return validRuleArgs(args);
  if (command === 'undo') return count === 2 && idPattern.test(argument);
  if (command === 'submit') return count === 2;
  if (command === 'profiles') return count >= 2 && count <= 26 && args.slice(1).every(did => didPattern.test(did));
  if (command === 'history') return count === 1 || (count === 2 && didPattern.test(argument));
  if (['keep', 'resume', 'release'].includes(command)) return count === 2 && didPattern.test(argument);
  return ['plan', 'apply', 'tick', 'pause', 'unpause'].includes(command) && count === 1;
}

async function applyPlan(pds, state, snapshot, plan, save, emit, run, authenticated = false) {
  for (const item of plan) emit(item);
  await save();
  if (plan.some(({ action }) => action === 'create' || action === 'delete')) {
    if (!authenticated) await pds.login(process.env.BSKY_AUTOMOD_APP_PASSWORD);
    await execute(pds, state, snapshot, plan, save, emit, run);
  }
}

async function readDraft(path) {
  if (path !== '-') return readFile(path, 'utf8');
  process.stdin.setEncoding('utf8');
  let contents = '';
  for await (const chunk of process.stdin) contents += chunk;
  return contents;
}

async function readState(path, account) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, account, entries: {} };
    throw error;
  }
  const state = JSON.parse(raw);
  if (state?.version !== 1 || state.account !== account || !state.entries ||
      typeof state.entries !== 'object' || Array.isArray(state.entries) ||
      (state.history !== undefined && !Array.isArray(state.history))) {
    throw new Error('Ownership ledger has an unexpected format or account.');
  }

  const isString = value => typeof value === 'string' && value.length > 0;
  for (const [did, entry] of Object.entries(state.entries)) {
    const validKey = typeof entry?.key === 'string' && /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/.test(entry.key);
    const valid = entry?.kind === 'external' ||
      (entry?.kind === 'held' && isString(entry.reason)) ||
      (entry?.kind === 'creating' && validKey && isString(entry.createdAt) && isString(entry.baseCommit)) ||
      (['owned', 'deleting'].includes(entry?.kind) && validKey && isString(entry.cid));
    if (!didPattern.test(did) || !valid ||
        (entry.deleteMode !== undefined && !['prune', 'release'].includes(entry.deleteMode))) {
      throw new Error('Ownership ledger has an invalid entry.');
    }
  }
  return state;
}

export async function writeJson(path, state) {
  const directory = dirname(path);
  const draft = join(directory, '.' + randomUUID() + '.tmp');
  const contents = JSON.stringify(state, null, 2) + '\n';
  try {
    const file = await open(draft, 'wx', 0o600);
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(draft, path);
    const parent = await open(directory, 'r');
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
    return contents;
  } finally {
    await rm(draft, { force: true });
  }
}
