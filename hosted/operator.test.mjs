import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('../automod', import.meta.url));
const did = 'did:plc:owner';
const publicHost = 'automod.example';

function getMetadata(port) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/oauth/client.json', headers: { Host: publicHost } }, async response => {
      try {
        assert.equal(response.statusCode, 200);
        response.setEncoding('utf8');
        let json = '';
        for await (const chunk of response) json += chunk;
        resolve(JSON.parse(json));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end();
  });
}

test('hosted launcher exposes a private operator socket and holds one service lock', { timeout: 15_000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'automod-operator-test-'));
  const directory = join(temp, 'host');
  const env = { ...process.env, BSKY_AUTOMOD_STATE_DIR: join(temp, 'local'), BSKY_AUTOMOD_HOST_DIR: directory };
  const hostArgs = ['host', '--origin', 'https://' + publicHost, '--port', '0'];
  const host = spawn(launcher, hostArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(host, 'exit');
  t.after(async () => {
    if (host.exitCode === null && host.signalCode === null) {
      host.kill();
      await exited;
    }
    await rm(temp, { recursive: true, force: true });
  });

  host.stderr.setEncoding('utf8');
  let errorLog = '';
  host.stderr.on('data', chunk => { errorLog += chunk; });
  const ready = await Promise.race([
    once(host.stdout, 'data').then(([chunk]) => chunk.toString()),
    exited.then(() => ''),
  ]);
  if (!ready && /listen EPERM.*operator\.sock/.test(errorLog)) {
    t.skip('This execution sandbox blocks Unix socket binding.');
    return;
  }
  const port = Number(ready.match(/127\.0\.0\.1:(\d+)/)?.[1]);
  assert.ok(port, errorLog || ready);
  assert.equal((await lstat(join(directory, 'operator.sock'))).mode & 0o777, 0o600);
  assert.equal((await lstat(join(directory, 'host.sqlite3'))).mode & 0o777, 0o600);
  assert.equal((await getMetadata(port)).client_id, 'https://' + publicHost + '/oauth/client.json');

  const duplicate = spawnSync(launcher, hostArgs, { env, timeout: 5_000 });
  assert.equal(duplicate.status, 75, 'a second daemon must fail with the lock conflict exit status');
  function run(...args) {
    const result = spawnSync(launcher, ['remote', ...args], { env, encoding: 'utf8', timeout: 5_000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  assert.deepEqual(run('invite', did), { invited: did });
  assert.deepEqual(run(did, 'connection'), { authorized: false });
  assert.deepEqual(run('uninvite', did), { uninvited: did, authorized: false, revocationConfirmed: true });
});
