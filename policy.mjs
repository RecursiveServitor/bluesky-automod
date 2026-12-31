import { selection } from './actions.mjs';
import { createHash } from 'node:crypto';
import { didPattern, publicReads, readConfig, resolveAccount } from './pds.mjs';

export const revisionOf = text => createHash('sha256').update(text).digest('hex');

export function policyOf(config, revision) {
  return { revision, allow: config.allow, rules: config.rules, ...(config.lists?.length && { lists: config.lists }) };
}

export async function normalizePolicy(config, draft, resolve = resolveAccount) {
  const validKeys = ['revision', 'allow', 'rules', 'lists'];
  if (!draft || Array.isArray(draft) || typeof draft !== 'object' ||
      !Object.keys(draft).every(key => validKeys.includes(key)) || !Array.isArray(draft.rules)) {
    throw new Error('A rules policy must contain rules and may contain lists, allow and revision.');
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
    const unique = [...new Set(inputs(values))];
    if (resolve === resolveAccount && convert === account && unique.every(value => didPattern.test(value))) return unique;
    return [...new Set(await publicReads(unique, convert))];
  }

  const lists = [];
  if (draft.lists !== undefined && !Array.isArray(draft.lists)) throw new Error('Expected an array of lists.');
  for (const list of draft.lists ?? []) {
    if (typeof list?.name !== 'string' ||
        !Object.keys(list).every(key => ['name', 'enabled', 'subjects', 'includes', 'action'].includes(key))) {
      throw new Error('Each list needs a name and can contain action, enabled, subjects and includes.');
    }
    lists.push({ name: list.name.trim(), ...selection(list.action), enabled: list.enabled === undefined ? true : list.enabled,
      subjects: await normalize(list.subjects ?? [], account),
      includes: [...new Set(inputs(list.includes ?? []))] });
  }
  const rules = [];
  for (const rule of draft.rules) {
    if (!rule || typeof rule.name !== 'string' ||
        !Object.keys(rule).every(key => ['name', 'subjects', 'likesOf', 'list', 'action'].includes(key))) {
      throw new Error('Each rule needs a name and can contain action, subjects, likesOf and list.');
    }
    rules.push({
      name: rule.name.trim(), ...selection(rule.action),
      ...(rule.list !== undefined && { list: rule.list }),
      subjects: await normalize(rule.subjects ?? [], account),
      likesOf: await normalize(rule.likesOf ?? [], post),
    });
  }
  return readConfig({ ...config, rules, ...(lists.length && { lists }), allow: await normalize(draft.allow ?? [], account) });
}
