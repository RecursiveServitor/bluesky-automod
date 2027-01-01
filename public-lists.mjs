import { didPattern, pages, publicApi, resolveAccount } from './pds.mjs';

const collection = 'app.bsky.graph.list';
const purpose = 'app.bsky.graph.defs#modlist';
const validKey = key => /^[a-zA-Z0-9._~:-]+$/.test(key) && key !== '.' && key !== '..';
const listPrefix = did => 'at://' + did + '/' + collection + '/';
const validName = name => typeof name === 'string' && name.trim().length > 0;
const validSubject = value => typeof value === 'string' && didPattern.test(value);

export async function canonicalList(input) {
  const match = input.match(/^https:\/\/bsky\.app\/profile\/([^/?#]+)\/lists\/([^/?#]+)\/?(?:[?#].*)?$/) ??
    input.match(/^at:\/\/([^/]+)\/app\.bsky\.graph\.list\/([^/]+)$/);
  if (!match || !validKey(match[2])) throw new Error('Enter a Bluesky list link or an AT list URI.');
  const author = input.startsWith('https://') ? decodeURIComponent(match[1]) : match[1];
  return listPrefix(await resolveAccount(author)) + match[2];
}

// Scan the owner's two collections once per inventory, regardless of how many
// lists were selected. Retry a moving repository rather than mixing revisions.
export async function ownLists(pds, members = true) {
  const origin = pds.resolveOrigin ? await pds.resolveOrigin() : pds.origin;
  const repo = pds.account;
  const records = name => pages(origin, 'com.atproto.repo.listRecords', { repo, collection: name }, 'records', pds.readFetch, undefined, pds.scan);
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = await pds.head(origin);
    const lists = new Map();
    for await (const { uri, value } of records(collection)) {
      if (!uri?.startsWith(listPrefix(repo)) || !validKey(uri.slice(listPrefix(repo).length)) ||
          value?.$type !== collection || typeof value.purpose !== 'string') {
        throw new Error('Invalid public list record.');
      }
      if (value.purpose !== purpose) continue;
      if (!validName(value.name)) throw new Error('The public moderation list has no name.');
      lists.set(uri, { uri, name: value.name, subjects: new Set() });
    }
    if (members && lists.size) {
      for await (const { uri, value } of records(collection + 'item')) {
        if (!uri?.startsWith('at://' + repo + '/' + collection + 'item/') || value?.$type !== collection + 'item' ||
            typeof value.list !== 'string' || !validSubject(value.subject)) throw new Error('Invalid list membership record.');
        lists.get(value.list)?.subjects.add(value.subject);
      }
    }
    if (head === await pds.head(origin)) {
      return new Map([...lists].map(([uri, row]) => [uri, { ...row, subjects: [...row.subjects].sort() }]));
    }
  }
  throw new Error('The source repository changed during the list scan. Try again.');
}

// Never use a pasted URL as a fetch destination. Foreign lists are read from
// the public AppView using a canonical, DID-pinned URI.
async function foreignList(pds, uri) {
  const creator = uri.split('/')[2];
  const subjects = new Set();
  const records = new Set();
  let first;
  function check({ list }) {
    if (list?.uri !== uri || list.creator?.did !== creator || list.purpose !== purpose || !validName(list.name)) {
      throw new Error('Expected the selected Bluesky moderation list.');
    }
    if (first && (list.cid !== first.cid || list.listItemCount !== first.listItemCount || list.name !== first.name)) {
      throw new Error('The list changed during pagination.');
    }
    first = list;
  }
  for await (const item of pages(publicApi, 'app.bsky.graph.getList', { list: uri }, 'items', pds.readFetch, check, pds.scan)) {
    if (!item?.uri?.startsWith('at://' + creator + '/' + collection + 'item/') || records.has(item.uri) ||
        !validSubject(item.subject?.did)) throw new Error('Invalid or repeated list item.');
    records.add(item.uri);
    subjects.add(item.subject.did);
  }
  if (first.listItemCount !== undefined && first.listItemCount !== records.size) {
    throw new Error('Bluesky returned an incomplete list. Try again later.');
  }
  return { uri, name: first.name, subjects: [...subjects].sort() };
}

export function sourceReader(pds) {
  let inventory;
  return async uri => {
    if (uri !== 'all' && !uri.startsWith(listPrefix(pds.account))) return [await foreignList(pds, uri)];
    inventory ??= ownLists(pds);
    const lists = await inventory;
    if (uri === 'all') return [...lists.values()];
    if (!lists.has(uri)) throw new Error('The selected moderation list no longer exists or changed purpose.');
    return [lists.get(uri)];
  };
}
