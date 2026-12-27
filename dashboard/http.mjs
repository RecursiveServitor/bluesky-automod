import { readFile } from 'node:fs/promises';
import { didPattern, profiles } from '../pds.mjs';
import { idPattern } from '../review.mjs';

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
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
    if (path === '/api/rules') return (await run(['rules', 'show']))[0];
    if (path === '/api/rules/active') return (await run(['rules', 'active']))[0];
    if (path === '/api/rules/status') return (await run(['rules', 'status']))[0];
    if (path === '/api/rules/batch') return (await run(['rules', 'batch']))[0];
    if (path === '/api/history') {
      const did = url.searchParams.get('did');
      if (did !== null && !didPattern.test(did)) throw new RequestError(400, 'Enter a valid account DID.');
      return (await run(did ? ['history', did] : ['history']))[0];
    }
  } else if (method === 'POST') {
    if (path === '/api/rules/preview') return (await run(['rules', 'preview', '-'], body))[0];
    if (path === '/api/rules/save') return (await run(['rules', 'save', '-'], body))[0];
    if (path === '/api/rules/review') return (await run(['rules', 'review']))[0];
    if (['/api/rules/activate', '/api/rules/once', '/api/undo'].includes(path)) {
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
    if (path === '/api/plan') return run(body.prune === true ? ['plan', '--prune'] : ['plan']);
    if (path === '/api/apply') return run(['apply']);
    if (path === '/api/pause') return (await run(['pause']))[0];
    if (path === '/api/unpause') return (await run(['unpause']))[0];
    if (['/api/keep', '/api/release', '/api/resume'].includes(path)) {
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
