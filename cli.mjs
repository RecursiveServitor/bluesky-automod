import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { didPattern, Pds, readConfig, targets } from './pds.mjs';
import { normalizePolicy, policyOf, revisionOf } from './policy.mjs';
import { execute, reconcile, recordEvent } from './reconcile.mjs';

const usage = `Usage:
  ./automod [--config FILE] plan [--prune]
  ./automod [--config FILE] apply [--prune]
  ./automod [--config FILE] tick
  ./automod [--config FILE] pause|unpause
  ./automod [--config FILE] history [DID]
  ./automod [--config FILE] keep|release|resume DID
  ./automod [--config FILE] rules show
  ./automod [--config FILE] rules preview|save FILE
  ./automod serve [--config FILE] [--port PORT]
`;

async function main() {
  const { values, positionals } = parseArgs({
    options: { config: { type: 'string', default: 'rules.json' }, prune: { type: 'boolean' }, help: { type: 'boolean' } },
    allowPositionals: true,
  });
  const [command, argument, input] = positionals;
  if (values.help || !command) {
    console.log(usage.trim());
    return;
  }
  if (!validInvocation(command, argument, input, positionals.length, values.prune)) {
    throw new Error(usage.trim());
  }

  const configPath = await realpath(values.config);
  const original = await readFile(configPath, 'utf8');
  const config = readConfig(JSON.parse(original));
  const revision = revisionOf(original);
  const directory = process.env.BSKY_AUTOMOD_STATE_DIR;
  if (!directory) throw new Error('Use the ./automod launcher.');
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('The state directory must be owned by you and accessible only to you.');
  }
  if (command === 'rules' && argument === 'show') {
    print(policyOf(config, revision));
    return;
  }
  const statePath = join(directory, config.accountDid + '.json');
  const state = await readState(statePath, config.accountDid);
  const save = () => writeJson(statePath, state);
  const pds = new Pds(config);

  if (command === 'rules') {
    const draft = JSON.parse(await readDraft(input));
    if (argument === 'save' && draft?.revision !== revision) {
      throw new Error('Rules have changed. Reload them before saving.');
    }
    const updated = await normalizePolicy(config, draft);
    if (argument === 'preview') {
      const desired = await targets(updated);
      const snapshot = await pds.snapshot();
      print({ policy: policyOf(updated, revision), plan: reconcile(pds, state, snapshot, desired, false) });
    } else {
      if (revisionOf(await readFile(configPath, 'utf8')) !== revision) {
        throw new Error('Rules have changed. Reload them before saving.');
      }
      const written = await writeJson(configPath, updated);
      print(policyOf(updated, revisionOf(written)));
    }
    return;
  }

  if (command === 'history') {
    const entries = Object.entries(state.entries).filter(([did]) => !argument || did === argument);
    print({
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
    print({ action: command, did: argument });
    return;
  }

  if (command === 'pause' || command === 'unpause') {
    state.paused = command === 'pause';
    await save();
    print({ paused: state.paused });
    return;
  }

  if (command === 'tick' && state.paused) {
    print({ action: 'skipped', reason: 'Scheduled runs are paused' });
    return;
  }

  if (command === 'release') {
    const entry = state.entries[argument];
    if (entry?.kind === 'held' && entry.reason === 'Released by the user') {
      print({ action: 'hold', did: argument, reason: entry.reason });
      return;
    }
    if (!['creating', 'owned', 'deleting'].includes(entry?.kind)) {
      throw new Error('There is no tool-owned or pending block to release.');
    }
    const snapshot = await pds.snapshot();
    const plan = reconcile(pds, state, snapshot, new Map(), false, argument);
    await applyPlan(pds, state, snapshot, plan, save);
    return;
  }

  if (command === 'plan') {
    const desired = await targets(config);
    const snapshot = await pds.snapshot();
    for (const item of reconcile(pds, state, snapshot, desired, values.prune)) print(item);
    return;
  }

  const run = { startedAt: new Date().toISOString(), status: 'running', kind: command };
  state.lastRun = run;
  await save();
  try {
    const desired = await targets(config);
    const snapshot = await pds.snapshot();
    const plan = reconcile(pds, state, snapshot, desired, values.prune);
    await applyPlan(pds, state, snapshot, plan, save);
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

function validInvocation(command, argument, input, count, prune) {
  if (prune && !['plan', 'apply'].includes(command)) return false;
  if (command === 'rules') {
    return (argument === 'show' && count === 2) ||
      (['preview', 'save'].includes(argument) && count === 3 && input);
  }
  if (command === 'history') return count === 1 || (count === 2 && didPattern.test(argument));
  if (['keep', 'resume', 'release'].includes(command)) return count === 2 && didPattern.test(argument);
  return ['plan', 'apply', 'tick', 'pause', 'unpause'].includes(command) && count === 1;
}

function print(value) {
  console.log(JSON.stringify(value));
}

async function applyPlan(pds, state, snapshot, plan, save) {
  for (const item of plan) print(item);
  await save();
  if (plan.some(({ action }) => action === 'create' || action === 'delete')) {
    await pds.login(process.env.BSKY_AUTOMOD_APP_PASSWORD);
    await execute(pds, state, snapshot, plan, save);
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

async function writeJson(path, state) {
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

main().catch(error => {
  console.error(error.message);
  if (error.cause?.code) console.error(error.cause.code);
  process.exitCode = 1;
});
