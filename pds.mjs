import { validAction } from './actions.mjs';
import { destinations, validateLists } from './lists.mjs';

const blockCollection = 'app.bsky.graph.block';
const batchMethod = 'com.atproto.repo.applyWrites';
export const blockBatchSize = 200;
export const publicApi = 'https://public.api.bsky.app';
export const didPattern = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;
const postPattern = /^at:\/\/(did:[a-z]+:[A-Za-z0-9._:%-]+)\/app\.bsky\.feed\.post\/[A-Za-z0-9._~:-]+$/;

export function readConfig(config) {
  function requireCondition(condition, message) {
    if (!condition) throw new Error(message);
  }

  requireCondition(config && typeof config === 'object', 'Expected a JSON configuration object.');
  requireCondition(Object.keys(config).every(key => ['accountDid', 'handle', 'pds', 'allow', 'rules', 'lists'].includes(key)),
    'Configuration supports accountDid, handle, pds, allow, lists and rules.');
  requireCondition(typeof config.accountDid === 'string' && didPattern.test(config.accountDid), 'Set accountDid to your Bluesky DID.');
  requireCondition(config.handle === undefined || (typeof config.handle === 'string' && /^[A-Za-z0-9.-]+$/.test(config.handle)),
    'Optional handle must be a Bluesky handle without @.');
  requireCondition(typeof config.pds === 'string', 'Set pds to your account’s HTTPS PDS origin.');
  const pds = new URL(config.pds);
  requireCondition(pds.protocol === 'https:' && !pds.username && !pds.password &&
    pds.pathname === '/' && !pds.search && !pds.hash, 'Set pds to your account’s HTTPS PDS origin.');
  requireCondition(Array.isArray(config.rules), 'Set rules to an array.');
  const allow = config.allow ?? [];
  const validDids = values => Array.isArray(values) &&
    values.every(value => typeof value === 'string' && didPattern.test(value));
  requireCondition(validDids(allow), 'allow must contain account DIDs.');
  const names = new Set();
  const lists = validateLists(config.lists ?? [], validDids);

  for (const rule of config.rules) {
    requireCondition(rule && typeof rule.name === 'string' && rule.name.trim() && !names.has(rule.name),
      'Each rule needs a unique name.');
    names.add(rule.name);
    requireCondition(validDids(rule.subjects ?? []), 'subjects must contain account DIDs.');
    const likes = rule.likesOf ?? [];
    requireCondition(Array.isArray(likes) && likes.every(uri => typeof uri === 'string' && postPattern.test(uri)),
      'likesOf must contain canonical AT post URIs using author DIDs.');
    requireCondition(rule.list === undefined || lists.has(rule.list), 'Choose an existing list for each assigned rule.');
    requireCondition(Object.keys(rule).every(key => ['name', 'subjects', 'likesOf', 'list', 'action'].includes(key)) && validAction(rule.action),
      'Choose a valid moderation action, name, subjects, likesOf and list.');
  }

  return { ...config, pds: pds.origin, allow };
}

async function xrpc(origin, method, {
  query, body, token, proxy, empty, scan, fetcher = globalThis.fetch, methodType = body === undefined ? 'GET' : 'POST',
} = {}) {
  const url = new URL('/xrpc/' + method, origin);
  url.search = new URLSearchParams(query);
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (proxy) headers['atproto-proxy'] = proxy;
  if (token) headers.authorization = 'Bearer ' + token;
  // A read can be abandoned immediately. A write must reach its durable
  // checkpoint even if Stop was pressed while waiting for the response.
  const read = methodType === 'GET';
  const signal = read ? scan?.signal : undefined;
  signal?.throwIfAborted();
  if (scan?.metrics) scan.metrics[read ? 'readRequests' : 'writeRequests']++;
  const timeout = AbortSignal.timeout(30_000);
  let response;
  try {
    response = await fetcher(url, {
      method: methodType,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
  signal?.throwIfAborted();
  if (empty && response.ok) return;
  const result = await response.json().catch(error => {
    signal?.throwIfAborted();
    if (response.ok) throw error;
    return {};
  });
  signal?.throwIfAborted();
  if (!response.ok) {
    const code = typeof result?.error === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(result.error)
      ? ' ' + result.error
      : '';
    const header = response.headers?.get('retry-after');
    const seconds = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
    throw Object.assign(new Error(method + ' returned HTTP ' + response.status + code), {
      xrpcCode: result?.error, httpStatus: response.status,
      retryAfter: Number.isFinite(seconds) && seconds > 0 && seconds < 8e12 ? seconds : undefined,
    });
  }
  return result;
}

const handlePattern = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i;

export function validAccount(value) {
  return value.length <= 2048 && (didPattern.test(value) || handlePattern.test(value.replace(/^@/, '')));
}

export async function resolveAccount(value) {
  const identifier = value.trim().replace(/^@/, '');
  if (didPattern.test(identifier)) return identifier;
  const handle = identifier.toLowerCase();
  if (!handlePattern.test(handle)) {
    throw new Error('Enter a Bluesky handle or account DID.');
  }
  const profile = await xrpc(publicApi, 'app.bsky.actor.getProfile', { query: { actor: handle } });
  if (profile.handle?.toLowerCase() !== handle || !didPattern.test(profile.did ?? '')) {
    throw new Error('Bluesky did not return a confirmed account for ' + handle + '.');
  }
  return profile.did;
}

export async function* pages(origin, method, query, field, fetcher, validate, scan) {
  const seen = new Set();
  let cursor;
  do {
    const params = { ...query, limit: 100 };
    if (cursor) params.cursor = cursor;
    const result = await xrpc(origin, method, { query: params, fetcher, scan });
    if (!Array.isArray(result[field])) throw new Error('Invalid response from ' + method);
    validate?.(result);
    if (scan?.metrics) {
      if (field === 'likes') scan.metrics.likes += result[field].length;
      if (query.collection === blockCollection) scan.metrics.blockRecords += result[field].length;
      scan.progress();
    }
    yield* result[field];
    cursor = result.cursor;
    if (cursor === undefined) break;
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) {
      throw new Error('Invalid pagination in ' + method);
    }
    seen.add(cursor);
  } while (cursor);
}

// Public lookups are independent. Retain input order and drain outstanding
// reads on failure. Pages of a single source still follow its cursor in order.
export async function publicReads(inputs, read, signal) {
  const values = new Array(inputs.length);
  let next = 0, failure;
  async function worker() {
    while (!failure && !signal?.aborted && next < inputs.length) {
      const index = next++;
      try {
        values[index] = await read(inputs[index]);
      } catch (error) {
        if (!failure || index < failure.index) failure = { index, error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(inputs.length, 4) }, worker));
  signal?.throwIfAborted();
  if (failure) throw failure.error;
  return values;
}

export async function matches(config, listLikes = likes, { submissions = [], includeDisabled = false, onUnavailable, scan, signal = scan?.signal } = {}) {
  const result = new Map();
  const lists = config.lists ?? [];
  const routes = destinations(lists, includeDisabled);

  const defaults = new Map(lists.map(list => [list.name, list.action]));
  function match(did, rule, post, source, kind, run, uri, override) {
    // Includes group the source's matches, never escalate a child mute to a parent block.
    const moderation = override ?? defaults.get(source);
    if (!result.has(did)) result.set(did, []);
    const evidence = result.get(did);
    for (const list of source ? routes.get(source) : [undefined]) {
      if (!evidence.some(item => item.rule === rule && item.post === post && item.list === list &&
          item.source === source && item.kind === kind)) {
        evidence.push({ rule, post, ...(moderation && { moderation }), ...(list && { list, source }), ...(kind && { kind, run }), ...(uri && { uri }) });
      }
    }
  }

  for (const list of lists) {
    if (!routes.get(list.name).size) continue;
    for (const did of list.subjects) match(did, 'Manual membership', undefined, list.name, 'manual');
  }
  for (const { list, did, run, mode, uri, action } of submissions) {
    if (!routes.get(list)?.size) continue;
    if (mode) match(did, mode === 'mirror' ? 'Bluesky mirror' : 'Bluesky snapshot', undefined, list, mode, undefined, uri);
    else match(did, 'Daemon submission', undefined, list, 'daemon', run, undefined, action);
  }
  const enabled = config.rules.filter(rule => !rule.list || routes.get(rule.list).size);
  const posts = [...new Set(enabled.flatMap(rule => rule.likesOf ?? []))];
  if (scan && posts.length) {
    scan.metrics.posts = posts.length;
    scan.phase('likes');
  }
  const observed = new Map(await publicReads(posts, async post => {
    try {
      return [post, { dids: await listLikes(post, scan ?? { signal }) }];
    } catch (error) {
      signal?.throwIfAborted();
      if (!onUnavailable) throw error;
      return [post, { error: error.message }];
    } finally {
      if (scan && !signal?.aborted) {
        scan.metrics.postsChecked++;
        scan.progress();
      }
    }
  }, signal));
  for (const rule of enabled) {
    for (const did of rule.subjects ?? []) match(did, rule.name, undefined, rule.list, undefined, undefined, undefined, rule.action);
    for (const post of rule.likesOf ?? []) {
      const result = observed.get(post);
      if (result.dids) {
        for (const did of result.dids) match(did, rule.name, post, rule.list, undefined, undefined, undefined, rule.action);
      } else {
        onUnavailable({ post, rule: rule.name, ...(rule.list && { source: rule.list }), moderation: rule.action ?? defaults.get(rule.list) ?? 'block',
          reason: result.error });
      }
    }
  }

  return result;
}

export function eligibleTargets(config, evidence) {
  const allowed = new Set([config.accountDid, ...config.allow]);
  const desired = new Map();
  for (const [did, references] of evidence) {
    if (!allowed.has(did)) desired.set(did, new Set(references.map(item => item.rule)));
  }
  return desired;
}

export async function targets(config, listLikes = likes) {
  return eligibleTargets(config, await matches(config, listLikes));
}

export async function profiles(dids) {
  const actors = [...new Set(dids)];
  const result = await xrpc(publicApi, 'app.bsky.actor.getProfiles', {
    query: actors.map(did => ['actors', did]),
  });
  if (!Array.isArray(result.profiles)) throw new Error('Bluesky profiles could not be loaded.');
  return Object.fromEntries(result.profiles.filter(profile => actors.includes(profile?.did) &&
    typeof profile.handle === 'string').map(profile => [profile.did, profile.handle]));
}

async function likes(uri, scan) {
  const subjects = [];
  for await (const like of pages(publicApi, 'app.bsky.feed.getLikes', { uri }, 'likes', undefined, undefined, scan)) {
    if (typeof like.actor?.did !== 'string' || !didPattern.test(like.actor.did)) {
      throw new Error('Invalid like actor from Bluesky.');
    }
    subjects.push(like.actor.did);
  }
  return subjects;
}

export class Pds {
  constructor(config, { readFetch, resolveOrigin, openOAuthSession, canMute, inventory } = {}) {
    this.inventory = inventory;
    this.canMute = canMute;
    this.origin = config.pds;
    this.account = config.accountDid;
    this.identifier = config.handle ?? config.accountDid;
    this.readFetch = readFetch;
    this.resolveOrigin = resolveOrigin;
    this.openOAuthSession = openOAuthSession;
  }

  uri(key) {
    return 'at://' + this.account + '/' + blockCollection + '/' + key;
  }

  async head(origin = this.origin) {
    const result = await xrpc(origin, 'com.atproto.sync.getLatestCommit', {
      query: { did: this.account }, fetcher: this.readFetch, scan: this.scan,
    });
    return contentId(result.cid);
  }

  async snapshot() {
    this.scan?.signal?.throwIfAborted();
    this.scan?.phase('blocks');
    const origin = this.resolveOrigin ? await this.resolveOrigin() : this.origin;
    this.snapshotOrigin = origin;
    const prefix = this.uri('');
    for (let attempt = 0; attempt < 3; attempt++) {
      // Resolve the host and ask the PDS for its live head on every read.
      const commit = await this.head(origin);
      const cached = this.inventory?.get(this.account, origin, commit);
      if (this.scan && this.inventory) this.scan.metrics[cached ? 'cacheHits' : 'cacheMisses']++;
      if (cached) return cached;
      const records = new Map();
      const subjects = new Set();
      const query = { repo: this.account, collection: blockCollection };
      for await (const record of pages(origin, 'com.atproto.repo.listRecords', query, 'records', this.readFetch, undefined, this.scan)) {
        const { uri, value } = record;
        if (typeof uri !== 'string' || !uri.startsWith(prefix) ||
            typeof value?.subject !== 'string' || !didPattern.test(value.subject) ||
            value.$type !== blockCollection || typeof value.createdAt !== 'string') {
          throw new Error('Invalid block record from account PDS.');
        }
        records.set(uri, { cid: contentId(record.cid), value });
        subjects.add(value.subject);
      }
      if (commit === await this.head(origin)) {
        const snapshot = { commit, records, subjects };
        this.inventory?.put(this.account, origin, snapshot);
        return snapshot;
      }
    }
    throw new Error('The account changed during all three inventory reads. Try again.');
  }

  // Build one private copy for the entire write sequence. The shared cache
  // holds serialized snapshots, so readers retain their original revision.
  inventoryUpdate(snapshot) {
    if (!this.inventory || !this.snapshotOrigin || snapshot.records.size > 100_000) return;
    let records, commit = snapshot.commit;
    return {
      confirmed: (operations, result) => {
        records ??= new Map(snapshot.records);
        for (const [i, { action, did, entry }] of operations.entries()) {
          const uri = this.uri(entry.key);
          if (action === 'delete') records.delete(uri);
          else records.set(uri, { cid: result.cids[i],
            value: { $type: blockCollection, subject: did, createdAt: entry.createdAt } });
        }
        commit = result.commit;
      },
      publish: () => {
        if (!records || commit === snapshot.commit) return;
        // A second record for a subject can survive the removal of our own.
        const subjects = new Set();
        for (const { value } of records.values()) subjects.add(value.subject);
        this.inventory.put(this.account, this.snapshotOrigin, { commit, records, subjects });
      },
    };
  }

  async login(password) {
    if (this.oauthSession || this.session) return;
    if (this.openOAuthSession) {
      this.oauthSession = await this.openOAuthSession(this.snapshotOrigin);
      return;
    }
    if (!password) throw Object.assign(new Error('Set BSKY_AUTOMOD_APP_PASSWORD to an app password to apply changes.'),
      { authorization: true });
    const response = await xrpc(this.origin, 'com.atproto.server.createSession', {
      body: { identifier: this.identifier, password },
    });
    this.acceptSession(response);
  }

  acceptSession(response) {
    if (response.did !== this.account || typeof response.accessJwt !== 'string' || !response.accessJwt ||
        typeof response.refreshJwt !== 'string' || !response.refreshJwt) {
      throw new Error('The PDS did not return a session for the configured DID.');
    }
    this.session = response;
    this.sessionTime = Date.now();
  }

  async appView(method, options) {
    if (this.canMute && !await this.canMute()) {
      throw Object.assign(new Error('Enable muting in Settings to use mute actions.'), { authorization: true });
    }
    const password = process.env.BSKY_AUTOMOD_APP_PASSWORD;
    if (!password && !this.openOAuthSession && !this.session) {
      throw Object.assign(new Error('Set BSKY_AUTOMOD_APP_PASSWORD to an app password to read private mute settings, including in previews.'),
        { authorization: true });
    }
    await this.login(password);
    if (!this.oauthSession) await this.refreshPasswordSession();
    return xrpc(this.snapshotOrigin ?? this.origin, 'app.bsky.' + method, {
      ...options, scan: this.scan, proxy: 'did:web:api.bsky.app#bsky_appview',
      ...(this.oauthSession ? { fetcher: (url, init) => this.oauthSession.fetchHandler(url.href, init) }
        : { token: this.session.accessJwt }),
    });
  }

  async muteStates(dids) {
    const states = new Map();
    if (this.scan && this.scan.metrics.phase !== 'writes') this.scan.phase('mutes');
    for (let i = 0; i < dids.length; i += 25) {
      this.scan?.signal?.throwIfAborted();
      const group = dids.slice(i, i + 25);
      const { profiles } = await this.appView('actor.getProfiles', { query: group.map(did => ['actors', did]) });
      if (!Array.isArray(profiles)) throw new Error('Could not read private mute settings.');
      if (this.scan) {
        this.scan.metrics.muteProfiles += profiles.length;
        this.scan.progress();
      }
      for (const { did, viewer } of profiles) {
        if (!group.includes(did) || typeof viewer?.muted !== 'boolean') continue;
        if (!viewer.muted && (typeof viewer.mutedOnlyReposts !== 'boolean' || typeof viewer.mutedOnlyQuoteposts !== 'boolean')) {
          throw new Error('Bluesky did not return scoped mute settings. Existing mutes were left unchanged.');
        }
        const mask = viewer.muted ? 7 : (viewer.mutedOnlyReposts ? 1 : 0) | (viewer.mutedOnlyQuoteposts ? 2 : 0);
        states.set(did, { mask, byList: !!viewer.mutedByList });
      }
    }
    return states;
  }

  async setMute(actor, mask) {
    const body = mask && mask !== 7 ? { actor, onlyReposts: !!(mask & 1), onlyQuoteposts: !!(mask & 2) } : { actor };
    await this.appView(mask ? 'graph.muteActor' : 'graph.unmuteActor', { body, empty: true });
  }

  async write(method, body) {
    const input = { repo: this.account, ...body };
    if (this.oauthSession) {
      return xrpc(this.snapshotOrigin, 'com.atproto.repo.' + method, {
        body: input, scan: this.scan,
        fetcher: (url, init) => this.oauthSession.fetchHandler(url.href, init),
      });
    }
    await this.refreshPasswordSession();
    return xrpc(this.origin, 'com.atproto.repo.' + method, {
      body: input, scan: this.scan,
      token: this.session.accessJwt,
    });
  }

  async refreshPasswordSession() {
    if (Date.now() - this.sessionTime <= 60_000) return;
    // Concurrent AppView requests must share one rotation of the refresh JWT.
    this.refreshing ??= xrpc(this.origin, 'com.atproto.server.refreshSession', {
      methodType: 'POST', token: this.session.refreshJwt,
    }).then(response => this.acceptSession(response)).finally(() => { this.refreshing = undefined; });
    await this.refreshing;
  }

  async applyWrites(operations, commit) {
    if (!operations.length || operations.length > blockBatchSize) throw new Error('Invalid block batch size.');
    const writes = operations.map(({ action, did, entry }) => {
      const record = { collection: blockCollection, rkey: entry.key };
      if (action === 'delete') return { $type: batchMethod + '#delete', ...record };
      if (action !== 'create') throw new Error('Unexpected block operation.');
      return { $type: batchMethod + '#create', ...record,
        value: { $type: blockCollection, subject: did, createdAt: entry.createdAt } };
    });
    const result = await this.write('applyWrites', { swapCommit: contentId(commit), validate: true, writes });
    // Older servers may omit metadata. Leave the durable intents for snapshot
    // reconciliation rather than guessing ownership or the next swapCommit.
    if (!Array.isArray(result.results) || result.results.length !== writes.length) {
      throw new Error('Incomplete block batch results. Recheck the repository before continuing.');
    }
    const next = advancedCommit(result, commit);
    const cids = writes.map((write, index) => {
      const row = result.results[index];
      if (row?.$type !== write.$type + 'Result') throw new Error('Unexpected block batch result.');
      if (write.$type === batchMethod + '#delete') return;
      if (row.uri !== this.uri(write.rkey)) throw new Error('Unexpected URI for created block.');
      return contentId(row.cid);
    });
    return { commit: next, cids };
  }

  async create(did, entry, commit) {
    const result = await this.write('createRecord', {
      collection: blockCollection, rkey: entry.key, swapCommit: commit, validate: true,
      record: { $type: blockCollection, subject: did, createdAt: entry.createdAt },
    });
    if (result.uri !== this.uri(entry.key)) throw new Error('Unexpected URI for created block.');
    return { cid: contentId(result.cid), commit: advancedCommit(result, commit) };
  }

  async remove(entry, commit) {
    const result = await this.write('deleteRecord', {
      collection: blockCollection, rkey: entry.key, swapRecord: entry.cid, swapCommit: commit,
    });
    return advancedCommit(result, commit);
  }
}

function advancedCommit(result, before) {
  const next = contentId(result.commit?.cid);
  if (next === before) throw new Error('Block change did not advance the repository.');
  return next;
}

function contentId(cid) {
  if (typeof cid !== 'string' || !cid) throw new Error('Expected a CID from the account PDS.');
  return cid;
}
