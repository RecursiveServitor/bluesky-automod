import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { didPattern, readConfig } from './pds.mjs';
import { policyRevision } from './review.mjs';

async function optional(read) {
  try {
    return await read();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function legacyLedger(raw, did) {
  if (raw === undefined) return {};
  const state = JSON.parse(raw);
  if (state?.version !== 1 || state.account !== did || !state.entries ||
      typeof state.entries !== 'object' || Array.isArray(state.entries) ||
      (state.history !== undefined && !Array.isArray(state.history))) {
    throw new Error('Ownership ledger has an unexpected format or account.');
  }
  const isString = value => typeof value === 'string' && value.length > 0;
  for (const [subject, entry] of Object.entries(state.entries)) {
    const validKey = typeof entry?.key === 'string' && /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/.test(entry.key);
    const valid = entry?.kind === 'external' ||
      (entry?.kind === 'held' && isString(entry.reason)) ||
      (entry?.kind === 'creating' && validKey && isString(entry.createdAt) && isString(entry.baseCommit)) ||
      (['owned', 'deleting'].includes(entry?.kind) && validKey && isString(entry.cid));
    if (!didPattern.test(subject) || !valid ||
        (entry.deleteMode !== undefined && !['prune', 'release'].includes(entry.deleteMode))) {
      throw new Error('Ownership ledger has an invalid entry.');
    }
  }
  return state;
}

export async function migrateAccount(store, directory, config, rawConfig = null) {
  const did = config.accountDid;
  if (store.exists(did)) return;
  const raw = await optional(() => readFile(join(directory, did + '.json'), 'utf8'));
  const archived = await optional(() => readFile(join(directory, did + '.retired-draft.json'), 'utf8'));
  if (raw === undefined && archived === undefined && rawConfig === null) return;
  const state = legacyLedger(raw, did);
  const active = readConfig({ ...config, ...state.activePolicy });
  const retiredDrafts = [];
  if (archived !== undefined) retiredDrafts.push(JSON.parse(archived));
  if (state.draftPolicy && policyRevision(state.draftPolicy) !== policyRevision(active) &&
      !retiredDrafts.some(draft => policyRevision(draft) === policyRevision(state.draftPolicy))) {
    retiredDrafts.push(state.draftPolicy);
  }
  store.importAccount(did, rawConfig, { ...state, retiredDrafts: retiredDrafts.length ? retiredDrafts : undefined });
}

const directoryName = did => createHash('sha256').update(did).digest('hex');

export async function migrateHostedAccounts(store, directory) {
  const accounts = join(directory, 'accounts');
  const folders = await optional(() => readdir(accounts, { withFileTypes: true })) ?? [];
  const migrated = new Set(store.initialized().map(directoryName));
  for (const folder of folders) {
    if (!folder.isDirectory() || !/^[a-f0-9]{64}$/.test(folder.name) || migrated.has(folder.name)) continue;
    const path = join(accounts, folder.name);
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error('The legacy account directory must be private and owned by the service user.');
    }
    const raw = await optional(() => readFile(join(path, 'rules.json'), 'utf8'));
    if (raw === undefined) continue;
    const config = readConfig(JSON.parse(raw));
    if (directoryName(config.accountDid) !== folder.name) throw new Error('The legacy rules file has an unexpected account.');
    await migrateAccount(store, path, config, raw);
  }
}
