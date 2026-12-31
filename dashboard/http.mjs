import { readFile } from 'node:fs/promises';
import { didPattern, profiles } from '../pds.mjs';
import { idPattern } from '../review.mjs';
import { validListArgs } from '../lists.mjs';
import { validAction } from '../actions.mjs';
import { validImportArgs } from '../imports.mjs';
import { validHistoryArgs } from '../history.mjs';

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/badges.js': ['badges.js', 'text/javascript; charset=utf-8'],
  '/badges.css': ['badges.css', 'text/css; charset=utf-8'],
  '/operations.js': ['operations.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
  '/login.html': ['login.html', 'text/html; charset=utf-8'],
};

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function responseHeaders(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
}

export function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

export async function bodyOf(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new RequestError(415, 'Expected a JSON body.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      request.resume();
      throw new RequestError(413, 'The request is too large.');
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // Reply with the same error for malformed JSON and other unsupported bodies.
  }
  throw new RequestError(400, 'Expected a JSON object.');
}

export async function api(run, method, url, body) {
  const path = url.pathname;
  if (method === 'GET') {
    if (path === '/api/imports') return (await run(['imports']))[0];
    if (path === '/api/imports/discover') return (await run(['imports', 'discover']))[0];
    if (path === '/api/lists') return (await run(['lists']))[0];
    if (path === '/api/lists/why') {
      const did = url.searchParams.get('did');
      if (!did || !didPattern.test(did)) throw new RequestError(400, 'Enter a valid account DID.');
      return (await run(['lists', 'why', did]))[0];
    }
    if (path === '/api/rules') return (await run(['rules', 'show']))[0];
    if (path === '/api/rules/active') return (await run(['rules', 'active']))[0];
    if (path === '/api/rules/status') return (await run(['rules', 'status']))[0];
    if (path === '/api/history') {
      const did = url.searchParams.get('did');
      if (did !== null && !didPattern.test(did)) throw new RequestError(400, 'Enter a valid account DID.');
      return (await run(did ? ['history', did] : ['history']))[0];
    }
  } else if (method === 'POST') {
    if (path === '/api/history/page') {
      // Keep search terms out of URLs and reverse proxy access logs.
      const options = Object.entries(body);
      if (!options.every(([, value]) => typeof value === 'string' || Number.isSafeInteger(value))) {
        throw new RequestError(400, 'Invalid history options.');
      }
      const args = ['history', 'page', ...options.map(([key, value]) => key + '=' + value)];
      if (!validHistoryArgs(args)) throw new RequestError(400, 'Enter a valid history page, handle or DID.');
      return (await run(args))[0];
    }
    if (path.startsWith('/api/imports/')) {
      const action = path.slice('/api/imports/'.length);
      let args = ['imports', action];
      if (action === 'preview' && Array.isArray(body.sources)) {
        if (!validAction(body.action)) throw new RequestError(400, 'Unknown import action.');
        if (body.action) args.push(body.action);
        args = args.concat(body.sources);
      } else if (action === 'inspect' || action === 'exceptions') {
        if (action === 'inspect') args.push(body.id, body.filter ?? 'all');
        else args.push(body.name);
        if (body.page !== undefined) args.push(Number.isSafeInteger(body.page) ? String(body.page) : undefined);
      } else if (action === 'coverage') {
        args.push(Number.isSafeInteger(body.page) ? String(body.page) : '1');
        if (body.name !== undefined) args.push(body.name);
        if (body.snapshotId !== undefined) {
          if (!body.name || typeof body.snapshotId !== 'string' || !idPattern.test(body.snapshotId)) throw new RequestError(400, 'Invalid inspection.');
          args.push('snapshot=' + body.snapshotId);
        }
      } else if (['snapshot', 'mirror'].includes(action)) {
        if (typeof body.id !== 'string' || !idPattern.test(body.id) || typeof body.enabled !== 'boolean') {
          throw new RequestError(400, 'Preview the import and choose an automation setting.');
        }
        if (!body.enabled) args.push('disabled');
        args.push(body.id);
        if (body.except !== undefined) {
          if (!Array.isArray(body.except)) throw new RequestError(400, 'Expected a list of skipped DIDs.');
          if (body.except.length) args = args.concat('except', body.except);
        }
      } else if (['remove', 'skip', 'restore'].includes(action)) {
        args.push(body.name, body.did);
        if (body.membershipRevision !== undefined) args.push(body.membershipRevision);
      } else if (body.name !== undefined) args.push(body.name);
      if (!validImportArgs(args)) throw new RequestError(400, 'Invalid import request.');
      return (await run(args))[0];
    }
    if (path === '/api/lists/rename') {
      const args = ['lists', 'rename', body.name, body.to, body.revision];
      if (!args.every(item => typeof item === 'string') || !validListArgs(args)) throw new RequestError(400, 'Choose a new list name.');
      return (await run(args))[0];
    }
    if (['/api/lists/inspect', '/api/lists/release', '/api/lists/remove'].includes(path)) {
      const action = path.split('/').at(-1);
      const args = ['lists', action, body.name];
      if (action === 'inspect' && body.page !== undefined) {
        args.push(Number.isSafeInteger(body.page) ? String(body.page) : undefined);
        if (body.snapshotId !== undefined) {
          if (typeof body.snapshotId !== 'string' || !idPattern.test(body.snapshotId)) throw new RequestError(400, 'Invalid inspection.');
          args.push('snapshot=' + body.snapshotId);
        }
      } else if (action !== 'inspect') args.push(action === 'remove' ? body.did : body.revision);
      if (action === 'remove' && body.membershipRevision !== undefined) args.push(body.membershipRevision);
      if (!args.every(item => typeof item === 'string') || !validListArgs(args)) throw new RequestError(400, 'Invalid list request.');
      const result = await run(args);
      return action === 'release' ? result : result[0];
    }
    if (path === '/api/rules/preview-one' || path === '/api/rules/snapshot') {
      if (typeof body.rule !== 'string' || !body.rule.trim() || !body.policy || typeof body.policy !== 'object') {
        throw new RequestError(400, 'Choose a rule to preview.');
      }
      return (await run(['rules', path.endsWith('/snapshot') ? 'snapshot' : 'preview', '-', 'rule=' + body.rule], body.policy))[0];
    }
    if (path === '/api/rules/preview') return (await run(['rules', 'preview', '-'], body))[0];
    if (path === '/api/rules/activate') return (await run(['rules', 'activate', '-'], body))[0];
    if (['/api/rules/once', '/api/rules/queue', '/api/rules/discard', '/api/undo', '/api/stop'].includes(path)) {
      if (typeof body.id !== 'string' || !idPattern.test(body.id)) throw new RequestError(400, 'Enter a valid ID.');
      return run([...path.slice('/api/'.length).split('/'), body.id]);
    }
    if (path === '/api/profiles') {
      if (!Array.isArray(body.dids) || body.dids.length < 1 || body.dids.length > 25 ||
          !body.dids.every(did => typeof did === 'string' && did.length <= 2048 && didPattern.test(did))) {
        throw new RequestError(400, 'Supply 1 to 25 account DIDs.');
      }
      return profiles(body.dids);
    }
    if (path === '/api/prune/preview') return (await run(['prune', 'preview']))[0];
    if (path === '/api/prune/apply') {
      if (typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) throw new RequestError(400, 'Review the changes again.');
      return run(['prune', 'apply', body.revision]);
    }
    if (path === '/api/plan') return run(body.prune === true ? ['plan', '--prune'] : ['plan']);
    if (path === '/api/apply') return run(['apply']);
    if (path === '/api/pause') return (await run(['pause']))[0];
    if (path === '/api/unpause') return (await run(['unpause']))[0];
    if (['/api/keep', '/api/release', '/api/resume', '/api/keep-mute', '/api/release-mute', '/api/resume-mute'].includes(path)) {
      if (typeof body.did !== 'string' || !didPattern.test(body.did)) throw new RequestError(400, 'Enter a valid account DID.');
      return run([path.slice('/api/'.length), body.did]);
    }
  }
  throw new RequestError(404, 'No such dashboard endpoint.');
}

export async function serveAsset(response, path) {
  if (!Object.hasOwn(assets, path)) return false;
  const [file, type] = assets[path];
  const contents = await readFile(new URL('./' + file, import.meta.url));
  response.writeHead(200, { 'Content-Type': type });
  response.end(contents);
  return true;
}
