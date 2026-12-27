import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { didPattern } from './pds.mjs';

const launcher = fileURLToPath(new URL('./automod', import.meta.url));
const hostPattern = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function responseHeaders(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
}

function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function runCli(config, args, input) {
  const env = { ...process.env };
  delete env.BSKY_AUTOMOD_DASHBOARD_PASSWORD;
  return new Promise((resolve, reject) => {
    const child = execFile(launcher, ['--config', config, ...args], { env, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error?.code === 75) return reject(new RequestError(409, 'Another automod command is running. Try again shortly.'));
        if (error) {
          const message = stderr.trim() || 'The automod command failed.';
          return reject(new RequestError(message.startsWith('Rules have changed.') ? 409 : 422, message));
        }
        try {
          const data = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
          resolve(data);
        } catch {
          reject(new RequestError(500, 'The automod command returned an unreadable result.'));
        }
      });
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

async function bodyOf(request) {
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

async function api(config, method, url, body) {
  const path = url.pathname;
  if (method === 'GET') {
    if (path === '/api/rules') return (await runCli(config, ['rules', 'show']))[0];
    if (path === '/api/history') {
      const did = url.searchParams.get('did');
      if (did !== null && !didPattern.test(did)) throw new RequestError(400, 'Enter a valid account DID.');
      return (await runCli(config, did ? ['history', did] : ['history']))[0];
    }
  } else if (method === 'POST') {
    if (path === '/api/rules/preview') return (await runCli(config, ['rules', 'preview', '-'], body))[0];
    if (path === '/api/rules/save') return (await runCli(config, ['rules', 'save', '-'], body))[0];
    if (path === '/api/plan') return runCli(config, body.prune === true ? ['plan', '--prune'] : ['plan']);
    if (path === '/api/apply') return runCli(config, ['apply']);
    if (path === '/api/pause') return (await runCli(config, ['pause']))[0];
    if (path === '/api/unpause') return (await runCli(config, ['unpause']))[0];
    if (['/api/keep', '/api/release', '/api/resume'].includes(path)) {
      if (typeof body.did !== 'string' || !didPattern.test(body.did)) throw new RequestError(400, 'Enter a valid account DID.');
      return runCli(config, [path.slice('/api/'.length), body.did]);
    }
  }
  throw new RequestError(404, 'No such dashboard endpoint.');
}

async function main() {
  const { values } = parseArgs({
    options: { config: { type: 'string', default: 'rules.json' }, port: { type: 'string', default: '8787' },
      help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log('Usage: ./automod serve [--config FILE] [--port PORT]');
    return;
  }
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port > 65535) throw new Error('Choose a port from 0 to 65535.');
  const password = process.env.BSKY_AUTOMOD_DASHBOARD_PASSWORD;
  if (!password || password.length < 16 || /[\r\n]/.test(password)) {
    throw new Error('Set BSKY_AUTOMOD_DASHBOARD_PASSWORD to a password of at least 16 characters.');
  }
  const expected = digest('automod:' + password);
  const config = resolve(values.config);
  await runCli(config, ['rules', 'show']);

  const server = createServer(async (request, response) => {
    responseHeaders(response);
    try {
      const host = request.headers.host;
      if (!hostPattern.test(host ?? '') || !request.url?.startsWith('/') || request.url.startsWith('//')) {
        throw new RequestError(403, 'Use the loopback dashboard address.');
      }
      const auth = request.headers.authorization?.match(/^Basic ([A-Za-z0-9+/=]+)$/i);
      if (!auth || !timingSafeEqual(expected, digest(Buffer.from(auth[1], 'base64')))) {
        response.setHeader('WWW-Authenticate', 'Basic realm="Bluesky automod", charset="UTF-8"');
        throw new RequestError(401, 'Dashboard sign-in required.');
      }
      const origin = new URL('http://' + host);
      const url = new URL(request.url, origin);
      if (url.origin !== origin.origin) {
        throw new RequestError(403, 'Use the loopback dashboard address.');
      }
      if (request.method === 'POST') {
        if (request.headers.origin !== origin.origin || request.headers['x-automod-request'] !== '1') {
          throw new RequestError(403, 'Dashboard writes require a same-origin request.');
        }
      }
      const asset = request.method === 'GET' && Object.hasOwn(assets, url.pathname) && assets[url.pathname];
      if (asset) {
        const [file, type] = asset;
        const contents = await readFile(new URL('./dashboard/' + file, import.meta.url));
        response.writeHead(200, { 'Content-Type': type });
        response.end(contents);
        return;
      }
      const body = request.method === 'POST' ? await bodyOf(request) : undefined;
      send(response, 200, await api(config, request.method, url, body));
    } catch (error) {
      if (!response.destroyed) {
        send(response, error.status ?? 500, { error: error.status ? error.message : 'Dashboard request failed.' });
      }
    }
  });
  server.on('error', error => {
    console.error(error.message);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    console.log('Bluesky automod dashboard at http://127.0.0.1:' + server.address().port);
  });
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
