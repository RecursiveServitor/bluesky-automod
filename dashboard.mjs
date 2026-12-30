import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readConfig } from './pds.mjs';
import { api, bodyOf, RequestError, responseHeaders, send, serveAsset } from './dashboard/http.mjs';

const launcher = fileURLToPath(new URL('./automod', import.meta.url));
const hostPattern = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;
function digest(value) {
  return createHash('sha256').update(value).digest();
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
          // Node 22 can print a SQLite warning before the CLI diagnostic.
          const conflict = message.match(/^Rules have changed\..*$/m);
          return reject(new RequestError(conflict ? 409 : 422, conflict?.[0] ?? message));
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

  // The standalone CLI takes one exclusive lock, even for reads. Queue this
  // dashboard's subprocesses in arrival order so independent panels do not
  // cause each other to fail with 409. External lock conflicts still surface.
  let pending = Promise.resolve();
  function invoke(args, input) {
    const result = pending.then(() => runCli(config, args, input));
    pending = result.then(() => {}, () => {});
    return result;
  }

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
      if (request.method === 'GET') {
        if (url.pathname === '/api/session') {
          const { accountDid } = readConfig(JSON.parse(await readFile(config, 'utf8')));
          send(response, 200, { hosted: false, account: accountDid });
          return;
        }
        if (await serveAsset(response, url.pathname)) return;
      }
      const body = request.method === 'POST' ? await bodyOf(request) : undefined;
      send(response, 200, await api(invoke, request.method, url, body));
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
