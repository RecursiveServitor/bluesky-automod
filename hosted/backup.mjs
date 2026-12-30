import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdtemp, open, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import * as sqlite from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { credentialFile, readKey } from './credentials.mjs';

const { DatabaseSync } = sqlite;
const magic = Buffer.from('automod-backup-v1\n');
const headerLength = magic.length + 12;
const tagLength = 16;

async function scratch(parent, work) {
  const temp = await mkdtemp(join(parent, '.automod-'));
  try { return await work(temp); }
  finally { await rm(temp, { recursive: true, force: true }); }
}

function inspect(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get() ||
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='oauth'").get()) {
      throw new Error('Invalid hosted database.');
    }
  } finally { db.close(); }
}

async function hash(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest();
}

async function publish(source, destination) {
  // Hard-link from a private sibling directory. Never replace a live database or archive.
  const file = await open(source, 'r');
  try { await file.sync(); } finally { await file.close(); }
  await link(source, destination);
  const parent = await open(dirname(destination), 'r');
  try { await parent.sync(); } finally { await parent.close(); }
}

async function sidecar(path) {
  return lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

async function encrypt(db, archive, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const header = Buffer.concat([magic, iv]);
  cipher.setAAD(header);
  const file = await open(archive, 'wx', 0o600);
  try {
    await file.writeFile(header);
    for await (const part of createReadStream(db)) await file.writeFile(cipher.update(part));
    await file.writeFile(Buffer.concat([cipher.final(), cipher.getAuthTag()]));
  } finally { await file.close(); }
}

async function decrypt(archive, db, key) {
  const file = await open(archive, 'r');
  try {
    const { size } = await file.stat();
    const header = Buffer.alloc(headerLength);
    const tag = Buffer.alloc(tagLength);
    if (size <= header.length + tag.length ||
        (await file.read(header, 0, header.length, 0)).bytesRead !== header.length ||
        !header.subarray(0, magic.length).equals(magic) ||
        (await file.read(tag, 0, tag.length, size - tag.length)).bytesRead !== tag.length) {
      throw new Error('Invalid backup header.');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(magic.length), { authTagLength: tagLength });
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    // Keep plaintext private and unpublished until authentication and SQLite checks succeed.
    await pipeline(file.createReadStream({ start: header.length, end: size - tag.length - 1, autoClose: false }),
      decipher, createWriteStream(db, { flags: 'wx', mode: 0o600 }));
  } finally { await file.close(); }
  inspect(db);
}

export async function restoreBackup(archive, destination, key, { pause = true } = {}) {
  await scratch(destination ? dirname(destination) : tmpdir(), async dir => {
    const db = join(dir, 'restored.sqlite3');
    await decrypt(archive, db, key);
    if (destination) {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        const exists = await sidecar(destination + suffix);
        if (exists) throw new Error('Restore requires a clean destination.');
      }
      if (pause) {
        const restored = new DatabaseSync(db);
        try {
          // A legacy archive may predate the unified account ledger.
          if (restored.prepare("SELECT 1 FROM sqlite_schema WHERE name='state_accounts' AND type='table'").get()) {
            restored.exec(`PRAGMA journal_mode = DELETE;
              UPDATE state_accounts SET metadata = json_set(metadata, '$.paused', json('true'));`);
          }
        } finally { restored.close(); }
        inspect(db);
      }
      await publish(db, destination);
    }
  });
}

export async function createBackup(source, destination, key, offline = false) {
  const info = await lstat(source);
  if (!info.isFile()) throw new Error('Expected a database file.');
  await scratch(tmpdir(), async dir => {
    let snapshot = source;
    if (offline) {
      if ((await sidecar(source + '-wal'))?.size || (await sidecar(source + '-journal'))?.size) {
        throw new Error('Uncheckpointed database. Use backup create to take an online snapshot.');
      }
    } else {
      snapshot = join(dir, 'snapshot.sqlite3');
      const live = new DatabaseSync(source, { readOnly: true });
      try {
        if (sqlite.backup) await sqlite.backup(live, snapshot);
        else live.prepare('VACUUM INTO ?').run(snapshot); // Node 22.13–22.15
      } finally { live.close(); }
    }
    const expected = await hash(snapshot);
    await scratch(dirname(destination), async out => {
      const archive = join(out, 'encrypted');
      const check = join(dir, 'check.sqlite3');
      await encrypt(snapshot, archive, key);
      await decrypt(archive, check, key);
      if (!expected.equals(await hash(check))) throw new Error('Restored database differs from its source.');
      await publish(archive, destination);
    });
  });
}

export async function dailyBackup(source, directory, key, date = new Date()) {
  const name = 'daily-' + date.toISOString().replaceAll(':', '-') + '.amdb';
  await createBackup(source, join(directory, name), key);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^daily-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\.amdb$/.test(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.name !== name && (await lstat(path)).mtimeMs < date.getTime() - 30 * 86400000) await unlink(path);
  }
  return name;
}

async function main([command, input, output, ...extra]) {
  if (!['create', 'archive', 'restore', 'verify', 'daily'].includes(command) || !input || extra.length ||
      (command === 'verify' ? !!output : !output)) {
    throw new Error('Usage: ./automod backup create|archive|daily DATABASE DESTINATION, restore ARCHIVE DATABASE (paused) or verify ARCHIVE');
  }
  const path = process.env.BSKY_AUTOMOD_BACKUP_KEY_FILE || credentialFile('backup.key');
  if (!path) throw new Error('Configure BSKY_AUTOMOD_BACKUP_KEY_FILE or supply the backup.key service credential.');
  const key = readKey(path);
  if (command === 'daily') return dailyBackup(input, output, key);
  if (command === 'verify' || command === 'restore') await restoreBackup(input, output, key);
  else await createBackup(input, output, key, command === 'archive');
  return 'Verified ' + basename(output ?? input);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(console.log, error => { console.error(error.message); process.exitCode = 1; });
}
