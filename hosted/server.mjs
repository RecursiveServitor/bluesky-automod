import { once } from 'node:events';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { bodyOf, RequestError, send } from '../dashboard/http.mjs';
import { migrateHostedAccounts } from '../migration.mjs';
import { createHostedApp } from './app.mjs';
import { createOAuth } from './oauth.mjs';
import { openStore, privateDirectory } from './store.mjs';

async function main() {
  const { values } = parseArgs({
    options: {
      origin: { type: 'string' },
      port: { type: 'string', default: '8787' },
      'interval-seconds': { type: 'string', default: '900' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('Usage: ./automod host --origin HTTPS_ORIGIN [--port PORT] [--interval-seconds SECONDS]');
    return;
  }
  if (!process.env.BSKY_AUTOMOD_HOST_DIR) throw new Error('Use the ./automod launcher.');
  if (!values.origin) throw new Error('Set --origin to the dashboard’s public HTTPS origin.');
  const url = new URL(values.origin);
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('Set --origin to the dashboard’s public HTTPS origin.');
  }
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port > 65535) throw new Error('Choose a port from 0 to 65535.');
  const interval = Number(values['interval-seconds']);
  if (!/^\d+$/.test(values['interval-seconds']) || interval < 1 || interval > 86400) {
    throw new Error('Choose a run interval from 1 to 86400 seconds.');
  }

  process.umask(0o077);
  const directory = resolve(process.env.BSKY_AUTOMOD_HOST_DIR);
  await privateDirectory(directory);
  const socket = join(directory, 'operator.sock');
  try {
    const stat = await lstat(socket);
    if (!stat.isSocket() || stat.uid !== process.getuid()) throw new Error('The operator socket path is occupied.');
    await unlink(socket);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const store = openStore(directory);
  let oauth;
  try {
    await migrateHostedAccounts(store.accounts, directory);
    oauth = await createOAuth(url.origin, store);
  } catch (error) {
    store.close();
    throw error;
  }
  const app = createHostedApp({ origin: url.origin, store, oauth });
  const control = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/') throw new RequestError(404, 'No such operator endpoint.');
      send(response, 200, await app.admin(await bodyOf(request)));
    } catch (error) {
      if (!response.destroyed) send(response, error.status ?? 500, { error: error.status ? error.message : 'Operator command failed.' });
    }
  });
  const web = createServer(app.web);
  let currentTick;
  let timer;
  let recoveryTimer;
  const recoveries = new Set();
  try {
    const ready = Promise.all([once(web, 'listening'), once(control, 'listening')]);
    web.listen(port, '127.0.0.1');
    control.listen(socket);
    await ready;
    await chmod(socket, 0o600);
    function recover() {
      const recovery = app.recover().catch(() => console.error('Batch recovery failed.'))
        .finally(() => recoveries.delete(recovery));
      recoveries.add(recovery);
    }
    recover();
    recoveryTimer = setInterval(recover, 5000);
    timer = setInterval(() => {
      if (currentTick) return;
      currentTick = app.tick().catch(() => console.error('Scheduled run management failed.'))
        .finally(() => { currentTick = undefined; });
    }, interval * 1000);
    console.log('Hosted Bluesky automod for ' + url.origin + ' listening on 127.0.0.1:' + web.address().port);
    await new Promise(resolve => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
  } finally {
    clearInterval(timer);
    clearInterval(recoveryTimer);
    await Promise.all([new Promise(resolve => web.close(resolve)), new Promise(resolve => control.close(resolve)), currentTick, ...recoveries]);
    await oauth.close();
    store.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
