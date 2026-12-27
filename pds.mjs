const blockCollection = 'app.bsky.graph.block';
const publicApi = 'https://public.api.bsky.app';
export const didPattern = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;
const postPattern = /^at:\/\/(did:[a-z]+:[A-Za-z0-9._:%-]+)\/app\.bsky\.feed\.post\/[A-Za-z0-9._~:-]+$/;

export function readConfig(config) {
  function requireCondition(condition, message) {
    if (!condition) throw new Error(message);
  }

  requireCondition(config && typeof config === 'object', 'Expected a JSON configuration object.');
  requireCondition(Object.keys(config).every(key => ['accountDid', 'handle', 'pds', 'allow', 'rules'].includes(key)),
    'Configuration supports accountDid, handle, pds, allow and rules.');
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

  for (const rule of config.rules) {
    requireCondition(rule && typeof rule.name === 'string' && rule.name.trim() && !names.has(rule.name),
      'Each rule needs a unique name.');
    names.add(rule.name);
    requireCondition(validDids(rule.subjects ?? []), 'subjects must contain account DIDs.');
    const likes = rule.likesOf ?? [];
    requireCondition(Array.isArray(likes) && likes.every(uri => typeof uri === 'string' && postPattern.test(uri)),
      'likesOf must contain canonical AT post URIs using author DIDs.');
    requireCondition(Object.keys(rule).every(key => ['name', 'subjects', 'likesOf'].includes(key)),
      'Rules support name, subjects and likesOf.');
  }

  return { ...config, pds: pds.origin, allow };
}

async function xrpc(origin, method, {
  query, body, token, fetcher = globalThis.fetch, methodType = body === undefined ? 'GET' : 'POST',
} = {}) {
  const url = new URL('/xrpc/' + method, origin);
  url.search = new URLSearchParams(query);
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = 'Bearer ' + token;
  const response = await fetcher(url, {
    method: methodType,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json();
  if (!response.ok) {
    const code = typeof result?.error === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(result.error)
      ? ' ' + result.error
      : '';
    throw Object.assign(new Error(method + ' returned HTTP ' + response.status + code), { xrpcCode: result?.error });
  }
  return result;
}

export async function resolveAccount(value) {
  const identifier = value.trim().replace(/^@/, '');
  if (didPattern.test(identifier)) return identifier;
  const handle = identifier.toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(handle)) {
    throw new Error('Enter a Bluesky handle or account DID.');
  }
  const profile = await xrpc(publicApi, 'app.bsky.actor.getProfile', { query: { actor: handle } });
  if (profile.handle?.toLowerCase() !== handle || !didPattern.test(profile.did ?? '')) {
    throw new Error('Bluesky did not return a confirmed account for ' + handle + '.');
  }
  return profile.did;
}

async function* pages(origin, method, query, field, fetcher) {
  const seen = new Set();
  let cursor;
  do {
    const params = { ...query, limit: 100 };
    if (cursor) params.cursor = cursor;
    const result = await xrpc(origin, method, { query: params, fetcher });
    if (!Array.isArray(result[field])) throw new Error('Invalid response from ' + method);
    yield* result[field];
    cursor = result.cursor;
    if (cursor === undefined) break;
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) {
      throw new Error('Invalid pagination in ' + method);
    }
    seen.add(cursor);
  } while (cursor);
}

export async function matches(config, listLikes = likes) {
  const result = new Map();
  const observed = new Map();

  function match(did, rule, post) {
    if (!result.has(did)) result.set(did, []);
    const evidence = result.get(did);
    if (!evidence.some(item => item.rule === rule && item.post === post)) evidence.push({ rule, post });
  }

  for (const rule of config.rules) {
    for (const did of rule.subjects ?? []) match(did, rule.name);
    for (const post of rule.likesOf ?? []) {
      if (!observed.has(post)) observed.set(post, await listLikes(post));
      for (const did of observed.get(post)) match(did, rule.name, post);
    }
  }

  return result;
}

export function eligibleTargets(config, evidence) {
  const allowed = new Set([config.accountDid, ...config.allow]);
  return new Map([...evidence].filter(([did]) => !allowed.has(did))
    .map(([did, references]) => [did, new Set(references.map(item => item.rule))]));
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

async function likes(uri) {
  const subjects = [];
  for await (const like of pages(publicApi, 'app.bsky.feed.getLikes', { uri }, 'likes')) {
    if (typeof like.actor?.did !== 'string' || !didPattern.test(like.actor.did)) {
      throw new Error('Invalid like actor from Bluesky.');
    }
    subjects.push(like.actor.did);
  }
  return subjects;
}

export class Pds {
  constructor(config, { readFetch, resolveOrigin, openOAuthSession } = {}) {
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
      query: { did: this.account }, fetcher: this.readFetch,
    });
    return contentId(result.cid);
  }

  async snapshot() {
    const origin = this.resolveOrigin ? await this.resolveOrigin() : this.origin;
    this.snapshotOrigin = origin;
    const prefix = this.uri('');
    for (let attempt = 0; attempt < 3; attempt++) {
      const commit = await this.head(origin);
      const records = new Map();
      const subjects = new Set();
      const query = { repo: this.account, collection: blockCollection };
      for await (const record of pages(origin, 'com.atproto.repo.listRecords', query, 'records', this.readFetch)) {
        const { uri, value } = record;
        if (typeof uri !== 'string' || !uri.startsWith(prefix) ||
            typeof value?.subject !== 'string' || !didPattern.test(value.subject) ||
            value.$type !== blockCollection || typeof value.createdAt !== 'string') {
          throw new Error('Invalid block record from account PDS.');
        }
        records.set(uri, { cid: contentId(record.cid), value });
        subjects.add(value.subject);
      }
      if (commit === await this.head(origin)) return { commit, records, subjects };
    }
    throw new Error('The account changed during all three inventory reads. Try again.');
  }

  async login(password) {
    if (this.openOAuthSession) {
      this.oauthSession = await this.openOAuthSession(this.snapshotOrigin);
      return;
    }
    if (!password) throw new Error('Set BSKY_AUTOMOD_APP_PASSWORD to an app password to apply changes.');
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

  async write(method, body) {
    const input = { repo: this.account, collection: blockCollection, ...body };
    if (this.oauthSession) {
      return xrpc(this.snapshotOrigin, 'com.atproto.repo.' + method, {
        body: input,
        fetcher: (url, init) => this.oauthSession.fetchHandler(url.href, init),
      });
    }
    if (Date.now() - this.sessionTime > 60_000) {
      this.acceptSession(await xrpc(this.origin, 'com.atproto.server.refreshSession', {
        methodType: 'POST',
        token: this.session.refreshJwt,
      }));
    }
    return xrpc(this.origin, 'com.atproto.repo.' + method, {
      body: input,
      token: this.session.accessJwt,
    });
  }

  async create(did, entry, commit) {
    const result = await this.write('createRecord', {
      rkey: entry.key, swapCommit: commit, validate: true,
      record: { $type: blockCollection, subject: did, createdAt: entry.createdAt },
    });
    if (result.uri !== this.uri(entry.key)) throw new Error('Unexpected URI for created block.');
    return { cid: contentId(result.cid), commit: contentId(result.commit?.cid) };
  }

  async remove(entry, commit) {
    const result = await this.write('deleteRecord', {
      rkey: entry.key, swapRecord: entry.cid, swapCommit: commit,
    });
    return contentId(result.commit?.cid);
  }
}

function contentId(cid) {
  if (typeof cid !== 'string' || !cid) throw new Error('Expected a CID from the account PDS.');
  return cid;
}
