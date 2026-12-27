import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { didPattern, Pds, readConfig, targets } from './pds.mjs';
import { execute, reconcile } from './reconcile.mjs';

const usage = `Usage:
  ./automod [--config FILE] plan [--prune]
  ./automod [--config FILE] apply [--prune]
  ./automod [--config FILE] keep DID
  ./automod [--config FILE] resume DID
`;

async function main() {
  const { values, positionals } = parseArgs({
    options: { config: { type: 'string', default: 'rules.json' }, prune: { type: 'boolean' }, help: { type: 'boolean' } },
    allowPositionals: true,
  });
  const [command, did] = positionals;
  if (values.help || !command) {
    console.log(usage.trim());
    return;
  }
  const edit = command === 'keep' || command === 'resume';
  if (edit ? positionals.length !== 2 || !didPattern.test(did) || values.prune
    : !['plan', 'apply'].includes(command) || positionals.length !== 1) {
    throw new Error(usage.trim());
  }

  const config = readConfig(JSON.parse(await readFile(values.config, 'utf8')));
  if (!process.env.BSKY_AUTOMOD_STATE_DIR) throw new Error('Use the ./automod launcher.');
  const directory = process.env.BSKY_AUTOMOD_STATE_DIR;
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('The state directory must be owned by you and accessible only to you.');
  }
  const statePath = join(directory, config.accountDid + '.json');
  const state = await readState(statePath, config.accountDid);
  const save = () => writeState(directory, statePath, state);

  if (edit) {
    const entry = state.entries[did];
    if (command === 'keep') {
      if (!['owned', 'external'].includes(entry?.kind)) throw new Error('There is no confirmed block to keep.');
      state.entries[did] = { kind: 'held', reason: 'Explicitly kept by the user' };
    } else {
      if (entry?.kind !== 'held') throw new Error('This account has no hold to clear.');
      delete state.entries[did];
    }
    await save();
    console.log(JSON.stringify({ action: command, did }));
    return;
  }

  const pds = new Pds(config);
  const desired = await targets(config);
  const snapshot = await pds.snapshot();
  const plan = reconcile(pds, state, snapshot, desired, values.prune);
  for (const item of plan) console.log(JSON.stringify(item));

  if (command === 'apply') {
    await save();
    if (plan.some(({ action }) => action === 'create' || action === 'delete')) {
      await pds.login(process.env.BSKY_AUTOMOD_APP_PASSWORD);
      await execute(pds, state, snapshot, plan, save);
    }
  }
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
      typeof state.entries !== 'object' || Array.isArray(state.entries)) {
    throw new Error('Ownership ledger has an unexpected format or account.');
  }

  const isString = value => typeof value === 'string' && value.length > 0;
  for (const [did, entry] of Object.entries(state.entries)) {
    const validKey = typeof entry?.key === 'string' && /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/.test(entry.key);
    const valid = entry?.kind === 'external' ||
      (entry?.kind === 'held' && isString(entry.reason)) ||
      (entry?.kind === 'creating' && validKey && isString(entry.createdAt) && isString(entry.baseCommit)) ||
      (['owned', 'deleting'].includes(entry?.kind) && validKey && isString(entry.cid));
    if (!didPattern.test(did) || !valid) throw new Error('Ownership ledger has an invalid entry.');
  }
  return state;
}

async function writeState(directory, path, state) {
  const draft = join(directory, '.' + randomUUID() + '.tmp');
  try {
    const file = await open(draft, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(state, null, 2) + '\n');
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
  } finally {
    await rm(draft, { force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  if (error.cause?.code) console.error(error.cause.code);
  process.exitCode = 1;
});
