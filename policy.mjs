import { createHash } from 'node:crypto';
import { readConfig, resolveAccount } from './pds.mjs';

export const revisionOf = text => createHash('sha256').update(text).digest('hex');

export function policyOf(config, revision) {
  return { revision, allow: config.allow, rules: config.rules };
}

export async function normalizePolicy(config, draft, resolve = resolveAccount) {
  const validKeys = ['revision', 'allow', 'rules'];
  if (!draft || Array.isArray(draft) || typeof draft !== 'object' ||
      !Object.keys(draft).every(key => validKeys.includes(key)) || !Array.isArray(draft.rules)) {
    throw new Error('A rules policy must contain rules and may contain allow and revision.');
  }

  const accountIds = new Map();
  function account(input) {
    const key = input.startsWith('did:') ? input : input.replace(/^@/, '').toLowerCase();
    if (!accountIds.has(key)) accountIds.set(key, resolve(input));
    return accountIds.get(key);
  }

  async function post(input) {
    const path = input.match(/^https:\/\/bsky\.app\/profile\/([^/?#]+)\/post\/([^/?#]+)\/?(?:[?#].*)?$/) ??
      input.match(/^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/);
    if (!path) throw new Error('Enter a Bluesky post link or an AT post URI.');
    if (!/^[A-Za-z0-9._~:-]+$/.test(path[2])) throw new Error('The Bluesky post key is invalid.');
    return 'at://' + await account(path[1]) + '/app.bsky.feed.post/' + path[2];
  }

  function inputs(values) {
    if (!Array.isArray(values) || !values.every(value => typeof value === 'string' && value.trim())) {
      throw new Error('Account and post inputs must be arrays of nonempty strings.');
    }
    return values.map(value => value.trim());
  }

  async function normalize(values, convert) {
    const result = new Set();
    for (const value of inputs(values)) result.add(await convert(value));
    return [...result];
  }

  const rules = [];
  for (const rule of draft.rules) {
    if (!rule || typeof rule.name !== 'string' ||
        !Object.keys(rule).every(key => ['name', 'subjects', 'likesOf'].includes(key))) {
      throw new Error('Each rule needs a name and can contain subjects and likesOf.');
    }
    rules.push({
      name: rule.name.trim(),
      subjects: await normalize(rule.subjects ?? [], account),
      likesOf: await normalize(rule.likesOf ?? [], post),
    });
  }
  return readConfig({ ...config, rules, allow: await normalize(draft.allow ?? [], account) });
}
