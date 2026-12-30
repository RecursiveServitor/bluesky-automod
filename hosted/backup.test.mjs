import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../state.mjs';
import { createBackup, dailyBackup, restoreBackup } from './backup.mjs';
import { openStore } from './store.mjs';

async function files(t) {
  const dir = await mkdtemp(join(tmpdir(), 'automod-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'host.sqlite3');
  const key = join(dir, 'external.key');
  await writeFile(key, randomBytes(32), { mode: 0o600 });
  const restored = join(dir, 'restored');
  await mkdir(restored);
  return { dir, db, key, restored, archive: join(dir, 'encrypted.amdb') };
}

test('legacy migration seals all OAuth values and authenticates each record in its own account', async t => {
  const { dir, db, key } = await files(t);
  const old = openDatabase(db);
  old.exec('CREATE TABLE oauth(space TEXT,key TEXT,value TEXT,expires INTEGER,PRIMARY KEY(space,key))');
  const rows = [['client','signing-key'], ['flow:abc','state'], ['grants','alice'], ['grants','bob']];
  for (const [space, id] of rows) {
    old.prepare('INSERT INTO oauth VALUES (?,?,?,NULL)').run(space, id, JSON.stringify({ test: 'private-' + id }));
  }
  old.close();
  const store = openStore(dir, key);
  for (const [space, id] of rows) assert.equal((await store.values(space).get(id)).test, 'private-' + id);
  store.close();
  assert.equal((await readFile(db)).includes('private-'), false);
  assert.throws(() => openStore(dir), /ENOENT/);
  const wrong = join(dir, 'wrong');
  await writeFile(wrong, randomBytes(32), { mode: 0o600 });
  assert.throws(() => openStore(dir, wrong), /authenticate/);
  await chmod(key, 0o644);
  assert.throws(() => openStore(dir, key), /private/);
  await chmod(key, 0o440);
  assert.throws(() => openStore(dir, key), /private/);
  await chmod(key, 0o600);
  const other = openDatabase(db);
  other.exec("UPDATE oauth SET value=(SELECT value FROM oauth WHERE key='bob') WHERE key='alice'");
  other.close();
  const reopened = openStore(dir, key);
  await assert.rejects(reopened.values('grants').get('alice'), /authenticate/);
  assert.equal(reopened.takeGrant('bob').test, 'private-bob');
  reopened.close();
});

test('online backups include committed WAL data, reject wrong keys and tampering, and restore without clobber', async t => {
  const { dir, db, key, restored, archive } = await files(t);
  const secret = randomBytes(32);
  const store = openStore(dir, key);
  const destination = join(restored, 'host.sqlite3');
  try {
    const did = 'did:example:private';
    store.invite(did);
    store.accounts.importAccount(did, '{}', { previews: { job: { runId: 'approved', plan: [], at: new Date().toISOString() } } });
    assert.deepEqual(store.accounts.dueAccounts(), [did]);
    await store.values('grants').set('alice', { refresh: 'renewable' });
    await assert.rejects(createBackup(db, archive, secret, true), /Uncheckpointed/);
    await createBackup(db, archive, secret);
    await assert.rejects(createBackup(db, archive, secret), /EEXIST/);
    await restoreBackup(archive, undefined, secret);
    await assert.rejects(restoreBackup(archive, destination, randomBytes(32)));
    assert.equal((await stat(archive)).mode & 0o777, 0o600);
    const bytes = await readFile(archive);
    assert.ok(!bytes.includes('SQLite format') && !bytes.includes('did:example:private'));
    for (const offset of [0, 20, 100, bytes.length - 1]) {
      const bad = Buffer.from(bytes);
      bad[offset] ^= 1;
      await writeFile(archive, bad);
      await assert.rejects(restoreBackup(archive, destination, secret));
      assert.deepEqual(await readdir(restored), []);
    }
    await writeFile(archive, bytes);
    await restoreBackup(archive, destination, secret);
    await assert.rejects(restoreBackup(archive, destination, secret), /EEXIST/);
    assert.equal((await stat(destination)).mode & 0o777, 0o600);
    const copy = openStore(restored, key);
    assert.ok(copy.admitted(did));
    assert.deepEqual(copy.accounts.dueAccounts(), []);
    assert.equal(copy.accounts.load(did).state.paused, true);
    assert.equal(copy.accounts.interruptedPreviews(did)[0].runId, 'approved');
    const { state, save } = copy.accounts.load(did);
    state.paused = false;
    save();
    assert.deepEqual(copy.accounts.dueAccounts(), [did]);
    assert.equal(copy.takeGrant('alice').refresh, 'renewable');
    copy.close();
    assert.equal(store.takeGrant('alice').refresh, 'renewable');
  } finally { store.close(); }
});

test('offline archive round trips exactly and retention only prunes expired daily copies after verification', async t => {
  const { dir, db, key, restored, archive } = await files(t);
  const secret = randomBytes(32);
  openStore(dir, key).close();
  await createBackup(db, archive, secret, true);
  const copy = join(restored, 'copy');
  await restoreBackup(archive, copy, secret, { pause: false });
  assert.deepEqual(await readFile(copy), await readFile(db));
  const file = join(dir, await dailyBackup(db, dir, secret, new Date(0)));
  await utimes(file, 0, 0);
  await utimes(archive, 0, 0);
  await assert.rejects(dailyBackup(archive, dir, secret));
  await stat(file);
  await dailyBackup(db, dir, secret);
  await assert.rejects(stat(file), /ENOENT/);
  await stat(archive);
});
