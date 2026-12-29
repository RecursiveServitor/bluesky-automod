import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function readKey(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const privateFile = stat.uid === process.getuid() && !(stat.mode & 0o077);
    // systemd may retain root ownership and grant the service an ACL. The
    // ACL mask then appears as group-read even though the group has no access.
    const systemCredential = (path === credentialFile('state.key') || path === credentialFile('backup.key')) &&
      path.startsWith('/run/credentials/') && stat.uid === 0 && stat.gid === 0 && (stat.mode & 0o777) === 0o440;
    if (!stat.isFile() || !(privateFile || systemCredential) || stat.size !== 32) {
      throw new Error('Expected a private 32-byte key file or a systemd service credential.');
    }
    const key = readFileSync(fd);
    if (key.length !== 32) throw new Error('Incomplete key file.');
    return key;
  } finally { closeSync(fd); }
}

export function credentialFile(name) {
  return process.env.CREDENTIALS_DIRECTORY && join(process.env.CREDENTIALS_DIRECTORY, name);
}

function storageKey(directory, configured, initialize) {
  if (configured) return readKey(configured);
  const local = join(directory, 'credential.key');
  if (initialize) {
    try {
      writeFileSync(local, randomBytes(32), { flag: 'wx', mode: 0o600, flush: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  return readKey(local);
}

function aad(space, name) {
  return Buffer.from(JSON.stringify(['automod.oauth.v1', space, name]));
}

// The database has no key material with which to decrypt its own OAuth records.
export function protectCredentials(db, directory, path = process.env.BSKY_AUTOMOD_KEY_FILE || credentialFile('state.key')) {
  db.exec('PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS credential_format (version INTEGER PRIMARY KEY, check_value TEXT NOT NULL)');
  const marker = db.prepare('SELECT * FROM credential_format').get();
  const key = storageKey(directory, path, !marker);

  function seal(space, name, value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad(space, name));
    const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return 'v1.' + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  }

  function unseal(space, name, value) {
    try {
      if (!value.startsWith('v1.')) throw new Error();
      const bytes = Buffer.from(value.slice(3), 'base64url');
      if (bytes.length < 29 || bytes.toString('base64url') !== value.slice(3)) throw new Error();
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
      cipher.setAAD(aad(space, name));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
    } catch {
      throw new Error('Could not authenticate hosted credentials. Check the state key and database.');
    }
  }

  if (marker) {
    if (marker.version !== 1 || unseal('format', 'check', marker.check_value) !== 1) {
      throw new Error('Unsupported credential format.');
    }
  } else {
    db.exec('BEGIN IMMEDIATE');
    try {
      const update = db.prepare('UPDATE oauth SET value=? WHERE space=? AND key=?');
      for (const { space, key: name, value } of db.prepare('SELECT space,key,value FROM oauth').all()) {
        let parsed;
        try { parsed = JSON.parse(value); } catch { throw new Error('Invalid legacy OAuth record.'); }
        update.run(seal(space, name, parsed), space, name);
      }
      db.prepare('INSERT INTO credential_format VALUES (1,?)').run(seal('format', 'check', 1));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    db.exec('VACUUM');
  }
  // Also finish clearing a pre-migration WAL if the previous startup was interrupted.
  if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) throw new Error('Hosted database is busy.');
  return { seal, unseal };
}
