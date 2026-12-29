import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { accountStore, openDatabase } from '../state.mjs';

export const sessionSeconds = 7 * 24 * 60 * 60;
export const flowSeconds = 10 * 60;
const now = () => Math.floor(Date.now() / 1000);
const token = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');

function tokenId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) ? digest(value) : '';
}

export async function privateDirectory(path) {
  await mkdir(path, { mode: 0o700, recursive: true });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('The hosted state directory must be owned by this user and accessible only to them.');
  }
}

export function openStore(directory) {
  const db = openDatabase(join(directory, 'host.sqlite3'));
  const accounts = accountStore(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS invites (did TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE IF NOT EXISTS extension_devices (
      id TEXT PRIMARY KEY NOT NULL, did TEXT NOT NULL REFERENCES invites(did) ON DELETE CASCADE,
      label TEXT NOT NULL, scope TEXT NOT NULL, created INTEGER NOT NULL,
      code TEXT UNIQUE, expires INTEGER, token TEXT UNIQUE, preview TEXT
    );
    CREATE TABLE IF NOT EXISTS extension_previews (
      device TEXT NOT NULL REFERENCES extension_devices(id) ON DELETE CASCADE,
      account TEXT NOT NULL, preview TEXT NOT NULL, PRIMARY KEY(device,preview),
      FOREIGN KEY(account,preview) REFERENCES state_previews(account,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS extension_previews_owner ON extension_previews(account,preview);
    INSERT OR IGNORE INTO extension_previews(device,account,preview)
      SELECT d.id,d.did,d.preview FROM extension_devices d
      JOIN state_previews p ON p.account=d.did AND p.id=d.preview
      WHERE d.preview IS NOT NULL AND json_extract(p.value, '$.runId') IS NULL;
    UPDATE extension_devices SET preview=NULL WHERE preview IS NOT NULL;
    CREATE TABLE IF NOT EXISTS submission_tokens (
      did TEXT PRIMARY KEY NOT NULL, id TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS browser_sessions (
      id TEXT PRIMARY KEY NOT NULL, did TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS flows (
      id TEXT PRIMARY KEY NOT NULL, did TEXT NOT NULL, mode TEXT NOT NULL,
      browser_id TEXT, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth (
      space TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, expires INTEGER,
      PRIMARY KEY (space, key)
    );
  `);
  const query = sql => db.prepare(sql);
  const statement = {
    admitted: query('SELECT did FROM invites WHERE did = ?'),
    invite: query('INSERT OR IGNORE INTO invites (did) VALUES (?)'),
    uninvite: query('DELETE FROM invites WHERE did = ?'),
    pair: query('INSERT INTO extension_devices (id,did,label,scope,created,code,expires) VALUES (?,?,?,?,?,?,?)'),
    redeem: query(`UPDATE extension_devices SET token=?, code=NULL, expires=NULL
      WHERE code=? AND expires>? RETURNING id,did,scope,label`),
    devices: query(`SELECT id,label,scope,created,expires FROM extension_devices
      WHERE did=? AND (expires IS NULL OR expires>?) ORDER BY rowid DESC`),
    device: query('SELECT id,did,scope,label FROM extension_devices WHERE token=?'),
    revoke: query('DELETE FROM extension_devices WHERE did=? AND id=?'),
    remember: query(`INSERT OR IGNORE INTO extension_previews(device,account,preview)
      SELECT d.id,d.did,p.id FROM extension_devices d JOIN state_previews p ON p.account=d.did
      WHERE d.id=? AND p.id=? AND json_extract(p.value, '$.runId') IS NULL`),
    ownsPreview: query('SELECT 1 FROM extension_previews WHERE device=? AND preview=?'),
    consumed: query('DELETE FROM extension_previews WHERE account=? AND preview=?'),
    pruneDevices: query('DELETE FROM extension_devices WHERE expires<=?'),
    submissionToken: query('SELECT id FROM submission_tokens WHERE did = ?'),
    submissionAccount: query(`SELECT t.did FROM submission_tokens t JOIN invites i ON i.did = t.did
      WHERE t.id = ?`),
    setSubmissionToken: query(`INSERT INTO submission_tokens (did, id) VALUES (?, ?)
      ON CONFLICT (did) DO UPDATE SET id = excluded.id`),
    revokeSubmissionToken: query('DELETE FROM submission_tokens WHERE did = ?'),
    listToken: query('SELECT token FROM state_lists WHERE account = ? AND name = ?'),
    setListToken: query('UPDATE state_lists SET token = ? WHERE account = ? AND name = ?'),
    clearListTokens: query('UPDATE state_lists SET token = NULL WHERE account = ?'),
    lookupList: query(`SELECT l.account AS did, l.name AS list FROM state_lists l JOIN invites i ON i.did = l.account
      WHERE l.token = ?`),
    startBrowser: query('INSERT INTO browser_sessions (id, did, expires) VALUES (?, ?, ?)'),
    browser: query(`SELECT s.id, s.did FROM browser_sessions s JOIN invites i ON i.did = s.did
      WHERE s.id = ? AND s.expires > ?`),
    removeBrowser: query('DELETE FROM browser_sessions WHERE id = ?'),
    removeBrowsers: query('DELETE FROM browser_sessions WHERE did = ?'),
    startFlow: query('INSERT INTO flows (id, did, mode, browser_id, expires) VALUES (?, ?, ?, ?, ?)'),
    claimFlow: query(`DELETE FROM flows WHERE id = ? AND expires > ?
      RETURNING id, did, mode, browser_id`),
    removeFlow: query('DELETE FROM flows WHERE id = ?'),
    removeFlows: query('DELETE FROM flows WHERE did = ?'),
    countFlows: query('SELECT count(*) AS total FROM flows'),
    get: query('SELECT value FROM oauth WHERE space = ? AND key = ? AND (expires IS NULL OR expires > ?)'),
    set: query(`INSERT INTO oauth (space, key, value, expires) VALUES (?, ?, ?, ?)
      ON CONFLICT (space, key) DO UPDATE SET value = excluded.value, expires = excluded.expires`),
    del: query('DELETE FROM oauth WHERE space = ? AND key = ?'),
    takeGrant: query("DELETE FROM oauth WHERE space = 'grants' AND key = ? RETURNING value"),
    clear: query('DELETE FROM oauth WHERE space = ?'),
    enabled: query("SELECT i.did FROM invites i JOIN oauth o ON o.space = 'grants' AND o.key = i.did ORDER BY i.did"),
    pruneBrowsers: query('DELETE FROM browser_sessions WHERE expires <= ?'),
    pruneFlows: query('DELETE FROM flows WHERE expires <= ?'),
    pruneOauth: query('DELETE FROM oauth WHERE expires <= ?'),
  };

  function prune() {
    const time = now();
    statement.pruneBrowsers.run(time);
    statement.pruneDevices.run(time);
    statement.pruneFlows.run(time);
    statement.pruneOauth.run(time);
  }

  function takeGrant(did) {
    const row = statement.takeGrant.get(did);
    return row ? JSON.parse(row.value) : undefined;
  }

  return {
    close: () => db.close(),
    accounts,
    pairExtension(did, label, scope) {
      const code = token();
      const id = randomUUID();
      const created = now();
      const expires = created + flowSeconds;
      statement.pair.run(id, did, label, scope, created, tokenId(code), expires);
      return { id, code, expires };
    },
    redeemExtension(code) {
      const value = token();
      const row = statement.redeem.get(tokenId(value), tokenId(code), now());
      if (row) return { ...row, token: value };
    },
    extensions: did => statement.devices.all(did, now()),
    extension: value => statement.device.get(tokenId(value)),
    revokeExtension: (did, id) => statement.revoke.run(did, id).changes === 1,
    extensionPreview: (id, preview) => statement.remember.run(id, preview),
    ownsPreview: (id, preview) => !!statement.ownsPreview.get(id, preview),
    consumePreview: (did, preview) => statement.consumed.run(did, preview),
    admitted: did => !!statement.admitted.get(did),
    invite: did => statement.invite.run(did),
    uninvite(did) {
      db.exec('BEGIN IMMEDIATE');
      try {
        statement.uninvite.run(did);
        statement.removeBrowsers.run(did);
        statement.removeFlows.run(did);
        statement.revokeSubmissionToken.run(did);
        statement.clearListTokens.run(did);
        const grant = takeGrant(did);
        db.exec('COMMIT');
        return grant;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    takeGrant,
    hasSubmissionToken: (did, list) => list ? !!statement.listToken.get(did, list)?.token : !!statement.submissionToken.get(did),
    submissionAccount: value => statement.submissionAccount.get(tokenId(value))?.did,
    submissionScope(value) {
      const id = tokenId(value);
      return statement.lookupList.get(id) ?? statement.submissionAccount.get(id);
    },
    rotateSubmissionToken(did, list) {
      const value = token();
      if (list) {
        if (!statement.setListToken.run(tokenId(value), did, list).changes) throw new Error('Unknown list.');
      } else statement.setSubmissionToken.run(did, tokenId(value));
      return value;
    },
    revokeSubmissionToken: (did, list) => list ? statement.setListToken.run(null, did, list) : statement.revokeSubmissionToken.run(did),
    enabled: () => statement.enabled.all().map(row => row.did),
    browserActive: ({ id, did }) => statement.browser.get(id, now())?.did === did,
    browser: value => statement.browser.get(tokenId(value), now()),
    startBrowser(did) {
      const value = token();
      statement.startBrowser.run(tokenId(value), did, now() + sessionSeconds);
      return value;
    },
    endBrowser: value => statement.removeBrowser.run(tokenId(value)),
    startFlow(did, mode, browserId) {
      prune();
      if (statement.countFlows.get().total >= 100) return undefined;
      const value = token();
      const id = tokenId(value);
      statement.startFlow.run(id, did, mode, browserId ?? null, now() + flowSeconds);
      return { value, id };
    },
    claimFlow: value => statement.claimFlow.get(tokenId(value), now()),
    endFlow(value) {
      const id = tokenId(value);
      statement.removeFlow.run(id);
      statement.clear.run('flow:' + id);
    },
    prune,
    values(space, ttl = null) {
      return {
        async get(key) {
          const row = statement.get.get(space, key, now());
          return row ? JSON.parse(row.value) : undefined;
        },
        async set(key, value) {
          statement.set.run(space, key, JSON.stringify(value), ttl === null ? null : now() + ttl);
        },
        async del(key) {
          statement.del.run(space, key);
        },
      };
    },
  };
}
