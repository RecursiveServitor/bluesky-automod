import { validAction } from './actions.mjs';

export const validListName = name => typeof name === 'string' && name.trim() === name &&
  name.length > 0 && !name.startsWith('-') && !/[\x00-\x1f\x7f]/.test(name);

export function validateLists(lists, validDids) {
  if (!Array.isArray(lists)) throw new Error('Expected an array of lists.');
  const index = new Map();
  for (const list of lists) {
    if (!validListName(list?.name) || index.has(list.name)) throw new Error('Give each list a unique name.');
    if (!Object.keys(list).every(key => ['name', 'enabled', 'subjects', 'includes', 'action'].includes(key)) || !validAction(list.action) ||
        typeof list.enabled !== 'boolean' || !validDids(list.subjects) || !Array.isArray(list.includes)) {
      throw new Error('A list needs a name, automation setting, accounts and included lists.');
    }
    index.set(list.name, list);
  }
  const done = new Set();
  const path = new Set();
  function visit(name) {
    if (done.has(name)) return;
    if (!index.has(name)) throw new Error('Choose an existing list to include.');
    if (path.has(name)) throw new Error('Lists cannot include themselves, even indirectly.');
    path.add(name);
    for (const child of index.get(name).includes) visit(child);
    path.delete(name);
    done.add(name);
  }
  for (const name of index.keys()) visit(name);
  return index;
}

// Build the inverse inclusion relation once. A disabled list also stops feeding its parents.
export function destinations(lists, includeDisabled) {
  const sources = new Map(lists.map(list => [list.name, list]));
  const result = new Map(lists.map(list => [list.name, new Set()]));
  function add(name, parent) {
    const list = sources.get(name);
    const targets = result.get(name);
    if ((!list.enabled && !includeDisabled) || targets.has(parent)) return;
    targets.add(parent);
    for (const child of list.includes) add(child, parent);
  }
  for (const list of lists) add(list.name, list.name);
  return result;
}

// The ledger follows live list identities. Append-only history continues
// to describe the names that were visible when each action happened.
export function renamePolicyList(state, policy, from, to, previousRevision, revisionFor) {
  if (!policy.lists?.some(item => item.name === from)) throw new Error('Unknown list.');
  if (policy.lists.some(item => item.name === to)) throw new Error('Choose a different, unused list name.');
  const rename = value => value === from ? to : value;
  const updated = structuredClone(policy);
  for (const list of updated.lists) {
    list.name = rename(list.name);
    list.includes = list.includes.map(rename);
  }
  for (const rule of updated.rules) if (rule.list) rule.list = rename(rule.list);
  function relabel(refs) {
    for (const ref of refs ?? []) {
      if (ref.list) ref.list = rename(ref.list);
      if (ref.source) ref.source = rename(ref.source);
    }
  }
  for (const entry of [...Object.values(state.entries), ...Object.values(state.mutes)]) {
    for (let cursor = entry; cursor; cursor = cursor.previous) {
      relabel(cursor.provenance?.evidence);
      relabel(cursor.pendingCreate?.provenance?.evidence);
    }
  }
  const next = revisionFor(updated);
  for (const [id, preview] of Object.entries(state.previews)) {
    if (!preview.runId) delete state.previews[id];
    else if (preview.editRevision === previousRevision) {
      preview.editRevision = next;
      for (const row of preview.plan) relabel(row.evidence);
    }
  }
  state.importReview = null;
  state.renameList = { from, to };
  state.activePolicy = updated;
  return { ...updated, revision: next };
}

export function validListArgs(args) {
  const [, action, name] = args;
  if (args.length === 1) return true;
  if (action === 'why') return args.length === 3 && /^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(name);
  if (action === 'rename') return validListName(name) && validListName(args[3]) &&
    (args.length === 4 || (args.length === 5 && /^[a-f0-9]{64}$/.test(args[4])));
  if (action === 'inspect' && args.length === 5 && /^snapshot=[0-9a-f-]{36}$/.test(args[4])) {
    return validListArgs(args.slice(0, 4));
  }
  return validListName(name) && (['inspect', 'release'].includes(action) && args.length === 3 ||
    action === 'inspect' && args.length === 4 && /^[1-9]\d*$/.test(args[3]) && Number.isSafeInteger(Number(args[3])) ||
    action === 'release' && args.length === 4 && /^[0-9a-f]{64}$/.test(args[3]) ||
    action === 'remove' && (args.length === 4 || (args.length === 5 && /^[a-f0-9]{64}$/.test(args[4]))) &&
      /^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(args[3]));
}
