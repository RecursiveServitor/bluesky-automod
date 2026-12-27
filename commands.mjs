import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { didPattern, Pds, profiles, readConfig } from './pds.mjs';
import { normalizePolicy, policyOf, revisionOf } from './policy.mjs';
import { execute, reconcile, recordEvent } from './reconcile.mjs';
import {
  capture, editorRevision, idPattern, inspect, policyRevision, remainingCandidates, reviewedPlan, undoPlan, validRuleArgs,
} from './review.mjs';
import { readSubmission, SubmissionError, submissionReceipt, submittedPlan } from './submission.mjs';
import { accountStore, openDatabase } from './state.mjs';
import { migrateAccount } from './migration.mjs';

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
  ./automod [--config FILE] rules once|discard PREVIEW_ID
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
  accounts,
} = {}) {
  const { values, positionals } = parseArgs({
    args,
    options: { config: { type: 'string', default: 'rules.json' }, prune: { type: 'boolean' }, help: { type: 'boolean' } },
    allowPositionals: true,
  });
  if (values.help || !positionals.length) {
    console.log(usage.trim());
    return;
  }
  if (!validInvocation(positionals, values.prune)) {
    throw new Error(usage.trim());
  }

  const configPath = accounts ? undefined : await realpath(values.config);
  const original = accounts ? accounts.config(expectedAccount) : await readFile(configPath, 'utf8');
  if (original === undefined) throw new Error('Sign in before running commands for this account.');
  const config = readConfig(JSON.parse(original));
  if (expectedAccount && config.accountDid !== expectedAccount) {
    throw new Error('The rules file has an unexpected account.');
  }
  let db;
  try {
    if (!accounts) {
      if (!stateDir) throw new Error('Use the ./automod launcher.');
      const info = await lstat(stateDir);
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
        throw new Error('The state directory must be owned by you and accessible only to you.');
      }
      db = openDatabase(join(stateDir, 'state.sqlite3'));
      accounts = accountStore(db);
      await migrateAccount(accounts, stateDir, config);
    }
    return await runAccountCommand({ values, positionals, config, configPath, original, accounts, makePds, emit, inputText });
  } finally {
    db?.close();
  }
}

async function runAccountCommand({ values, positionals, config, configPath, original, accounts, makePds, emit, inputText }) {
  const [command, argument, input] = positionals;
  const did = config.accountDid;
  const revision = revisionOf(original);
  const includePreviews = command === 'undo' ||
    (command === 'rules' && ['preview', 'once', 'discard', 'activate'].includes(argument));
  const includeEntries = command === 'rules' ? ['preview', 'once'].includes(argument) :
    !['profiles', 'pause', 'unpause'].includes(command);
  const subject = ['history', 'keep', 'resume', 'release'].includes(command) ? argument : undefined;
  const { state, save } = accounts.load(did, { includeEntries, includePreviews, subject });
  const pds = makePds(config);
  const active = readConfig({ ...config, ...state.activePolicy });
  const activeRevision = policyRevision(active);
  const activePolicy = policyOf(active);
  const editRevision = editorRevision(revision, activePolicy);
  const remaining = preview => remainingCandidates(preview, accounts.runHistory(did, preview.runId));
  if (command === 'rules') {
    if (argument === 'show' || argument === 'active') {
      emit({ ...activePolicy, revision: editRevision });
      return;
    }
    if (argument === 'status') {
      emit({ activeRevision });
      return;
    }
    if (argument === 'discard') {
      if (!state.previews[input]) throw new Error('This preview is no longer available.');
      delete state.previews[input];
      await save();
      emit({ discarded: input });
      return;
    }
    if (argument === 'once') {
      const preview = state.previews?.[input];
      if (preview?.editRevision !== editRevision) throw new Error('Rules have changed. Preview the rules again.');
      const run = startRun('once', preview.revision);
      if (preview.runId) {
        run.id = preview.runId;
        preview.plan = remaining(preview);
      } else {
        preview.runId = run.id;
        preview.startedAt = run.startedAt;
      }
      await runWithStatus(state, run, save, async () => {
        const snapshot = await pds.snapshot();
        const plan = reviewedPlan(preview, pds, state, snapshot);
        // Retire skips before writing. Retrying must never expand the batch.
        preview.plan = plan.filter(row => row.action === 'create');
        await applyPlan(pds, state, snapshot, plan, save, emit, run);
        delete state.previews[input];
      });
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
        const duplicate = Object.values(state.previews).find(existing => !existing.runId && existing.revision === preview.revision &&
          JSON.stringify(existing.plan) === JSON.stringify(candidates));
        previewId = duplicate?.id ?? preview.id;
        if (!duplicate) {
          state.previews[preview.id] = { ...preview, editRevision };
          await save();
        }
      }
      emit({ policy: policyOf(updated, editRevision), plan, previewId });
    } else {
      if (configPath && revisionOf(await readFile(configPath, 'utf8')) !== revision) {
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
    const previous = accounts.submission(did, key);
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
    if (key) state.submission = { key, value: { digest, runId: run.id } };
    let receipt;
    await runWithStatus(state, run, save, async () => {
      const snapshot = await pds.snapshot();
      const plan = submittedPlan(active, dids, pds, state, snapshot);
      await applyPlan(pds, state, snapshot, plan, save, () => {}, run);
      receipt = submissionReceipt(run, dids, plan, { history: accounts.runHistory(did, run.id) });
      if (key) state.submission.value.receipt = receipt;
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
      events: accounts.history(did, argument),
      interruptedBatches: argument ? undefined : accounts.interruptedPreviews(did)
        .filter(preview => preview.editRevision === editRevision)
        .map(preview => ({ previewId: preview.id, runId: preview.runId, startedAt: preview.startedAt,
          remaining: remaining(preview) })),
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
    const plan = undoPlan(argument, pds, state, snapshot, accounts.runHistory(did, argument));
    for (const [id, preview] of Object.entries(state.previews)) {
      if (preview.runId === argument) delete state.previews[id];
    }
    await applyPlan(pds, state, snapshot, plan, save, emit);
    return;
  }

  if (command === 'plan') {
    const { plan } = await inspect(active, pds, state, { prune: values.prune });
    for (const item of plan) emit(item);
    return;
  }

  const run = startRun(command, activeRevision);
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

async function applyPlan(pds, state, snapshot, plan, save, emit, run) {
  for (const item of plan) emit(item);
  await save();
  if (plan.some(({ action }) => action === 'create' || action === 'delete')) {
    await pds.login(process.env.BSKY_AUTOMOD_APP_PASSWORD);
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
