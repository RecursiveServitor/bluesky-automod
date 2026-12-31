import { chmodSync, closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { historyGroup, historyReader, pageRange, pageSize } from './history.mjs';

export function openDatabase(path) {
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid()) throw new Error('The state database must be a file owned by you.');
  if (stat.mode & 0o077) chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function metadata(state) {
  return JSON.stringify({ activePolicy: state.activePolicy, paused: state.paused, lastRun: state.lastRun,
    pendingUndos: state.pendingUndos, retiredDrafts: state.retiredDrafts });
}

const previewCutoff = () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

// The scheduler and collapsed history cards need job headers, not the
// candidates' full evidence. Keep these expressions identical to the index.
const jobFields = ['runId', 'startedAt', 'retryAt', 'suspended', 'failures', 'error'];
const jobColumn = field => `json_extract(value, '$.${field}')`;

export function accountStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS state_accounts (
      did TEXT PRIMARY KEY NOT NULL, config TEXT, metadata TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS state_entries (
      account TEXT NOT NULL REFERENCES state_accounts(did), subject TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (account, subject)
    );
    CREATE INDEX IF NOT EXISTS state_owned_run ON state_entries(account, json_extract(value, '$.provenance.run'))
      WHERE json_extract(value, '$.kind') IN ('owned','creating','deleting');
    CREATE INDEX IF NOT EXISTS state_owned_mute_run ON state_entries(account, json_extract(value, '$.mute.provenance.run'))
      WHERE json_extract(value, '$.mute.kind') = 'owned';
    CREATE TABLE IF NOT EXISTS state_events (
      id INTEGER PRIMARY KEY, account TEXT NOT NULL REFERENCES state_accounts(did),
      subject TEXT NOT NULL, run TEXT, value TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS state_events_account ON state_events(account, id);
    CREATE INDEX IF NOT EXISTS state_events_subject ON state_events(account, subject, id);
    CREATE INDEX IF NOT EXISTS state_events_run ON state_events(account, run, id);
    CREATE INDEX IF NOT EXISTS state_events_group ON state_events(account, ${historyGroup}, json_extract(value,'$.action'), id);
    CREATE TABLE IF NOT EXISTS state_previews (
      account TEXT NOT NULL REFERENCES state_accounts(did), id TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (account, id)
    );
    CREATE INDEX IF NOT EXISTS state_previews_interrupted ON state_previews(account)
      WHERE json_extract(value, '$.runId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS state_preview_headers ON state_previews(
      account, json_extract(value, '$.editRevision'), id, ${jobFields.map(jobColumn).join(', ')}, json_array_length(value, '$.plan'))
      WHERE json_extract(value, '$.runId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS state_previews_due ON state_previews(coalesce(json_extract(value, '$.retryAt'), ''), account)
      WHERE json_extract(value, '$.runId') IS NOT NULL AND json_extract(value, '$.suspended') IS NULL;
    CREATE INDEX IF NOT EXISTS state_previews_identity ON state_previews(account, json_extract(value, '$.identity'))
      WHERE json_extract(value, '$.runId') IS NULL;
    CREATE INDEX IF NOT EXISTS state_previews_expiration ON state_previews(coalesce(json_extract(value, '$.at'), ''))
      WHERE json_extract(value, '$.runId') IS NULL;
    CREATE TABLE IF NOT EXISTS state_submissions (
      account TEXT NOT NULL REFERENCES state_accounts(did), key TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (account, key)
    );
    CREATE TABLE IF NOT EXISTS state_lists (
      account TEXT NOT NULL REFERENCES state_accounts(did), name TEXT NOT NULL,
      id TEXT NOT NULL UNIQUE, token TEXT UNIQUE, PRIMARY KEY (account, name)
    );
    CREATE TABLE IF NOT EXISTS state_members (
      account TEXT NOT NULL, list TEXT NOT NULL, subject TEXT NOT NULL, run TEXT NOT NULL,
      FOREIGN KEY (account, list) REFERENCES state_lists(account, name) ON DELETE CASCADE,
      PRIMARY KEY (account, list, subject)
    );
    CREATE TABLE IF NOT EXISTS state_imports (
      account TEXT NOT NULL, list TEXT NOT NULL, uri TEXT NOT NULL, value TEXT NOT NULL,
      FOREIGN KEY (account, list) REFERENCES state_lists(account, name) ON DELETE CASCADE,
      PRIMARY KEY (account, list), UNIQUE (account, uri)
    );
    CREATE TABLE IF NOT EXISTS state_inspections (
      account TEXT NOT NULL REFERENCES state_accounts(did), id TEXT NOT NULL,
      kind TEXT NOT NULL, expires INTEGER NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (account, id)
    );
    CREATE INDEX IF NOT EXISTS state_inspections_expiration ON state_inspections(expires);
    CREATE TABLE IF NOT EXISTS state_member_pages (
      account TEXT NOT NULL, inspection TEXT NOT NULL, page INTEGER NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (account, inspection, page),
      FOREIGN KEY (account, inspection) REFERENCES state_inspections(account, id) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS state_import_reviews (
      account TEXT PRIMARY KEY NOT NULL REFERENCES state_accounts(did), value TEXT NOT NULL
    );
  `);
  if (!db.prepare('PRAGMA table_info(state_members)').all().some(column => column.name === 'action')) {
    db.exec('ALTER TABLE state_members ADD COLUMN action TEXT');
  }
  const prepare = sql => db.prepare(sql);
  const list = prepare('SELECT id FROM state_lists WHERE account = ? AND name = ?');
  const names = prepare('SELECT name FROM state_lists WHERE account = ?');
  const createList = prepare('INSERT INTO state_lists (account, name, id) VALUES (?, ?, ?)');
  const deleteList = prepare('DELETE FROM state_lists WHERE account = ? AND name = ?');
  const memberQuery = 'SELECT list, subject AS did, run, action FROM state_members WHERE account = ?';
  const members = prepare(memberQuery + ' ORDER BY rowid');
  const listMembers = prepare(memberQuery + ' AND list = ? ORDER BY rowid');
  const selectedMembers = prepare(memberQuery + ' AND list = ? AND subject IN (SELECT value FROM json_each(?))');
  const addMember = prepare(`INSERT INTO state_members (account, list, subject, run, action) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(account,list,subject) DO UPDATE SET action=excluded.action, run=excluded.run WHERE action IS NOT excluded.action`);
  const dropMember = prepare('DELETE FROM state_members WHERE account = ? AND list = ? AND subject = ?');
  const imports = prepare('SELECT value FROM state_imports WHERE account = ? ORDER BY rowid');
  const listImport = prepare('SELECT value FROM state_imports WHERE account = ? AND list = ?');
  const putImport = prepare(`INSERT INTO state_imports (account, list, uri, value) VALUES (?, ?, ?, ?)
    ON CONFLICT(account, list) DO UPDATE SET value = excluded.value WHERE uri = excluded.uri`);
  const review = prepare('SELECT value FROM state_import_reviews WHERE account = ?');
  const putReview = prepare('INSERT OR REPLACE INTO state_import_reviews (account, value) VALUES (?, ?)');
  const dropReview = prepare('DELETE FROM state_import_reviews WHERE account = ?');

  const expireInspections = prepare('DELETE FROM state_inspections WHERE expires <= ?');
  const lookupInspection = prepare('SELECT value FROM state_inspections WHERE account=? AND id=? AND kind=? AND expires>?');
  const addInspection = prepare('INSERT INTO state_inspections VALUES (?,?,?,?,?)');
  const addPage = prepare('INSERT INTO state_member_pages VALUES (?,?,?,?)');
  const getPage = prepare('SELECT value FROM state_member_pages WHERE account=? AND inspection=? AND page=?');
  const trimInspections = prepare(`DELETE FROM state_inspections WHERE rowid IN
    (SELECT rowid FROM state_inspections WHERE account=? ORDER BY rowid DESC LIMIT -1 OFFSET 8)`);

  function renameList(did, { from, to }) {
    // Defer both child constraints until all three names agree. Updating the
    // existing row keeps its stable ID, token, permissions and receipt scope.
    db.exec('PRAGMA defer_foreign_keys=ON');
    if (!prepare('UPDATE state_lists SET name=? WHERE account=? AND name=?').run(to, did, from).changes) {
      throw new Error('Unknown list.');
    }
    prepare('UPDATE state_members SET list=? WHERE account=? AND list=?').run(to, did, from);
    prepare("UPDATE state_imports SET list=?, value=json_set(value, '$.list', ?) WHERE account=? AND list=?")
      .run(to, to, did, from);
  }

  function syncLists(did, lists) {
    const wanted = new Set(lists.map(item => item.name));
    for (const { name } of names.all(did)) {
      if (!wanted.delete(name)) deleteList.run(did, name);
    }
    for (const name of wanted) createList.run(did, name, randomUUID());
  }
  const account = prepare('SELECT config, metadata FROM state_accounts WHERE did = ?');
  const ids = prepare('SELECT did FROM state_accounts WHERE config IS NOT NULL');
  const insertAccount = prepare('INSERT INTO state_accounts (did, config, metadata) VALUES (?, ?, ?)');
  const updateAccount = prepare('UPDATE state_accounts SET metadata = ? WHERE did = ?');
  const entries = prepare('SELECT subject AS key, value FROM state_entries WHERE account = ? ORDER BY rowid');
  const subjectEntry = prepare('SELECT subject AS key, value FROM state_entries WHERE account = ? AND subject = ?');
  const selectedEntries = prepare(`SELECT subject AS key, value FROM state_entries WHERE account = ?
    AND subject IN (SELECT value FROM json_each(?))`);
  const updateEntry = prepare(`INSERT INTO state_entries (account, subject, value) VALUES (?, ?, ?)
    ON CONFLICT (account, subject) DO UPDATE SET value = excluded.value`);
  const removeEntry = prepare('DELETE FROM state_entries WHERE account = ? AND subject = ?');
  const appendEvent = prepare('INSERT INTO state_events (account, subject, run, value) VALUES (?, ?, ?, ?)');
  const events = prepare('SELECT value FROM state_events WHERE account = ? ORDER BY id DESC');
  const subjectEvents = prepare('SELECT value FROM state_events WHERE account = ? AND subject = ? ORDER BY id DESC');
  const runEvents = prepare('SELECT value FROM state_events WHERE account = ? AND run = ? ORDER BY id');
  const completed = prepare(`SELECT subject FROM state_events WHERE account = ? AND run = ?
    AND json_extract(value, '$.action') IN ('blocked','muted')`);
  const previews = prepare('SELECT id AS key, value FROM state_previews WHERE account = ?');
  const preview = prepare(`SELECT id AS key, value FROM state_previews WHERE account = ? AND id = ?
    AND (json_extract(value, '$.runId') IS NOT NULL OR json_extract(value, '$.at') > ?)`);
  const duplicatePreview = prepare(`SELECT id FROM state_previews WHERE account = ?
    AND json_extract(value, '$.runId') IS NULL AND json_extract(value, '$.identity') = ?`);
  const expirePreviews = prepare(`DELETE FROM state_previews WHERE json_extract(value, '$.runId') IS NULL
    AND coalesce(json_extract(value, '$.at'), '') <= ?`);
  const interrupted = prepare(`SELECT value FROM state_previews
    WHERE account = ? AND json_extract(value, '$.runId') IS NOT NULL ORDER BY rowid DESC`);
  const headers = prepare(`SELECT id, ${jobFields.map(field => jobColumn(field) + ' AS ' + field).join(', ')},
    json_array_length(value, '$.plan') AS count FROM state_previews INDEXED BY state_preview_headers
    WHERE account = ? AND json_extract(value, '$.editRevision') = ? AND json_extract(value, '$.runId') IS NOT NULL
    ORDER BY rowid DESC`);
  const jobCount = prepare(`SELECT count(*) AS n FROM state_previews
    WHERE account = ? AND json_extract(value, '$.editRevision') = ? AND json_extract(value, '$.runId') IS NOT NULL`);
  // Deduplicate after the deadline range scan. DISTINCT on account makes
  // SQLite prefer the account index and parse every queued plan each tick.
  const pending = prepare(`SELECT p.account FROM state_previews p
    JOIN state_accounts a ON a.did = p.account
    WHERE json_extract(p.value, '$.runId') IS NOT NULL
      AND json_extract(p.value, '$.suspended') IS NULL
      AND coalesce(json_extract(p.value, '$.retryAt'), '') <= ?
      AND NOT coalesce(json_extract(a.metadata, '$.paused'), 0)`);
  const updatePreview = prepare(`INSERT INTO state_previews (account, id, value) VALUES (?, ?, ?)
    ON CONFLICT (account, id) DO UPDATE SET value = excluded.value`);
  const removePreview = prepare('DELETE FROM state_previews WHERE account = ? AND id = ?');
  const submission = prepare('SELECT value FROM state_submissions WHERE account = ? AND key = ?');
  const updateSubmission = prepare(`INSERT INTO state_submissions (account, key, value) VALUES (?, ?, ?)
    ON CONFLICT (account, key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value`);

  const append = (did, event) => appendEvent.run(did, event.did, event.provenance?.run ?? null, JSON.stringify(event));
  const decode = rows => rows.map(row => JSON.parse(row.value));

  function importAccount(did, config, state = {}) {
    transaction(db, () => {
      if (account.get(did)) return;
      insertAccount.run(did, config, metadata(state));
      syncLists(did, state.activePolicy?.lists ?? []);
      for (const [subject, entry] of Object.entries(state.entries ?? {})) updateEntry.run(did, subject, JSON.stringify(entry));
      for (const event of state.history ?? []) append(did, event);
      for (const [id, preview] of Object.entries(state.previews ?? {})) updatePreview.run(did, id, JSON.stringify(preview));
      for (const [key, result] of Object.entries(state.submissions ?? {})) updateSubmission.run(did, key, JSON.stringify(result));
    });
  }

  function ownership(did, subjects, index) {
    const rows = subjects === undefined ? entries.all(did) :
      subjects.length === 1 ? subjectEntry.all(did, subjects[0]) :
      subjects.length ? selectedEntries.all(did, JSON.stringify(subjects)) : [];
    // Blocks and mutes have independent ownership and holds, but checkpoint
    // together in the same subject row so history paging stays account-based.
    const blocks = {}, mutes = {};
    for (const { key, value } of rows) {
      index?.set(key, value);
      const entry = JSON.parse(value);
      if (entry.mute) {
        mutes[key] = entry.mute;
        if (entry.kind === 'mute') continue;
        delete entry.mute;
      }
      blocks[key] = entry;
    }
    return { entries: blocks, mutes };
  }

  function load(did, { includeEntries = true, subject, subjects, includePreviews = false,
    previewId, previewSubjects = false, trackReplacements = false } = {}) {
    const row = account.get(did);
    let persisted = row?.metadata;
    const entryIndex = new Map(), previewIndex = new Map();
    const state = { ...JSON.parse(persisted ?? '{}'), account: did, previews: undefined };
    function loadPreviews() {
      if (state.previews) return state.previews;
      const rows = previewId ? preview.all(did, previewId, previewCutoff()) : previews.all(did);
      state.previews = {};
      for (const { key, value } of rows) {
        previewIndex.set(key, value);
        state.previews[key] = JSON.parse(value);
      }
      return state.previews;
    }
    if (includePreviews) loadPreviews();
    // A reviewed job may narrow its candidate set, never expand it.
    if (previewSubjects) subjects = state.previews[previewId]?.plan.map(row => row.did) ?? [];
    Object.assign(state, ownership(did, !includeEntries ? [] : subject ? [subject] : subjects, entryIndex));

    // Reconciliation replaces entire ownership records. Only those commands
    // opt in. General edits (including list renames) can mutate nested fields
    // and still compare the complete ledger against the saved rows.
    const dirty = trackReplacements ? new Set() : undefined;
    if (dirty) {
      const track = {
        set(rows, id, value) {
          if (rows[id] !== value) dirty.add(id);
          rows[id] = value;
          return true;
        },
        deleteProperty(rows, id) {
          if (Object.hasOwn(rows, id)) dirty.add(id);
          return delete rows[id];
        },
      };
      state.entries = new Proxy(state.entries, track);
      state.mutes = new Proxy(state.mutes, track);
    }

    function changes(values, before, key, mutes) {
      const keys = key ? [].concat(key) : (mutes && dirty) || new Set([...before.keys(), ...Object.keys(values ?? {}), ...Object.keys(mutes ?? {})]);
      return [...keys].map(id => {
        const value = mutes?.[id] ? { ...(values[id] ?? { kind: 'mute' }), mute: mutes[id] } : values?.[id];
        return [id, JSON.stringify(value)];
      })
        .filter(([id, value]) => before.get(id) !== value);
    }

    function save(changedSubject) {
      const next = changedSubject && persisted !== undefined ? persisted : metadata(state);
      const entryChanges = includeEntries ? changes(state.entries, entryIndex, changedSubject, state.mutes) : [];
      const previewChanges = state.previews && !changedSubject ? changes(state.previews, previewIndex) : [];
      const pending = state.history ?? [];
      transaction(db, () => {
        if (persisted === undefined) insertAccount.run(did, null, next);
        else if (persisted !== next) updateAccount.run(next, did);
        if (!changedSubject && state.renameList) renameList(did, state.renameList);
        if (!changedSubject && state.syncLists) syncLists(did, state.syncLists);
        if (!changedSubject && state.importReview !== undefined) {
          if (state.importReview === null) dropReview.run(did);
          else putReview.run(did, JSON.stringify(state.importReview));
        }
        if (!changedSubject && state.importChanges) {
          for (const item of state.importChanges) {
            if (!putImport.run(did, item.list, item.uri, JSON.stringify(item)).changes) {
              throw new Error('This private list already has another source.');
            }
          }
        }
        if (!changedSubject && state.dropMember) {
          const { name, subject } = state.dropMember;
          dropMember.run(did, name, subject);
        }
        if (!changedSubject && state.addMembers) {
          const { name, subjects, run } = state.addMembers;
          for (const subject of subjects) addMember.run(did, name, subject, run, state.addMembers.action ?? null);
        }
        for (const [id, value] of entryChanges) {
          if (value === undefined) removeEntry.run(did, id);
          else updateEntry.run(did, id, value);
        }
        for (const [id, value] of previewChanges) {
          if (value === undefined) removePreview.run(did, id);
          else updatePreview.run(did, id, value);
        }
        for (const event of pending) append(did, event);
        if (!changedSubject && state.submission) {
          updateSubmission.run(did, state.submission.key, JSON.stringify(state.submission.value));
        }
      });
      if (changedSubject) {
        for (const id of [].concat(changedSubject)) dirty?.delete(id);
      } else dirty?.clear();
      persisted = next;
      if (!changedSubject) {
        delete state.renameList;
        delete state.syncLists;
        delete state.addMembers;
        delete state.dropMember;
        delete state.importReview;
        delete state.importChanges;
      }
      for (const [index, rows] of [[entryIndex, entryChanges], [previewIndex, previewChanges]]) {
        for (const [id, value] of rows) {
          if (value === undefined) index.delete(id);
          else index.set(id, value);
        }
      }
      state.history = [];
    }

    return { state, save, loadPreviews };
  }

  return {
    config: did => account.get(did)?.config,
    exists: did => !!account.get(did),
    initialized: () => ids.all().map(row => row.did),
    importAccount, load, ownership,
    listId: (did, name) => list.get(did, name)?.id,
    listNames: did => names.all(did).map(row => row.name),
    members(did, name, subjects) {
      const rows = subjects ? selectedMembers.all(did, name, JSON.stringify(subjects)) :
        name ? listMembers.all(did, name) : members.all(did);
      return rows.map(({ action, ...row }) => action ? { ...row, action } : row);
    },
    imports: (did, name) => decode(name ? listImport.all(did, name) : imports.all(did)),
    importReview: did => JSON.parse(review.get(did)?.value ?? 'null'),
    interruptedPreviews: did => decode(interrupted.all(did)),
    preview: (did, id) => JSON.parse(preview.get(did, id, previewCutoff())?.value ?? 'null'),
    expirePreviews() {
      expireInspections.run(Date.now());
      return expirePreviews.run(previewCutoff()).changes;
    },
    rememberInspection(did, kind, value) {
      const id = randomUUID();
      const now = Date.now();
      transaction(db, () => {
        expireInspections.run(now);
        const { members, ...header } = kind === 'members' ? value : {};
        const data = members ? { ...header, memberCount: members.length } : value;
        addInspection.run(did, id, kind, now + 5 * 60_000, JSON.stringify(data));
        if (members) {
          for (let i = 0; i < members.length; i += pageSize) {
            addPage.run(did, id, 1 + i / pageSize, JSON.stringify(members.slice(i, i + pageSize)));
          }
        }
        trimInspections.run(did);
      });
      return id;
    },
    inspection(did, kind, id, page) {
      const row = lookupInspection.get(did, id, kind, Date.now());
      if (!row) throw new Error('This inspection expired. Open it again for fresh results.');
      const report = JSON.parse(row.value);
      if (kind === 'members' && report.memberCount !== undefined) {
        const range = pageRange(report.memberCount, page);
        const part = getPage.get(did, id, range.page);
        if (!part) throw new Error('This inspection expired. Open it again for fresh results.');
        delete report.memberCount;
        report.range = range;
        report.members = JSON.parse(part.value);
      }
      return report;
    },
    rememberPreview(did, value) {
      return transaction(db, () => {
        expirePreviews.run(previewCutoff());
        const duplicate = duplicatePreview.get(did, value.identity);
        if (duplicate) return duplicate.id;
        if (!account.get(did)) insertAccount.run(did, null, '{}');
        updatePreview.run(did, value.id, JSON.stringify(value));
        return value.id;
      });
    },
    dueAccounts: () => [...new Set(pending.all(new Date().toISOString()).map(row => row.account))],
    pendingCount: (did, revision) => jobCount.get(did, revision).n,
    pendingJobs(did, revision) {
      return headers.all(did, revision).map(row => {
        for (const field of jobFields) if (row[field] === null) delete row[field];
        return row;
      });
    },
    historyPage: historyReader(db),
    completedSubjects: (did, run) => new Set(completed.all(did, run).map(row => row.subject)),
    history: (did, subject) => decode(subject ? subjectEvents.all(did, subject) : events.all(did)),
    runHistory: (did, run) => decode(runEvents.all(did, run)),
    submission: (did, key) => key === undefined ? undefined : JSON.parse(submission.get(did, key)?.value ?? 'null') ?? undefined,
  };
}
