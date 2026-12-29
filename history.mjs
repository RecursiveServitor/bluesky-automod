import { didPattern, validAccount } from './pds.mjs';
import { idPattern } from './review.mjs';

const size = 25;

export function validHistoryArgs(args) {
  if (args.length === 1) return true;
  if (args[1] !== 'page') return args.length === 2 && didPattern.test(args[1]);
  const seen = new Set();
  for (const arg of args.slice(2)) {
    const [key, value, extra] = arg.split('=');
    if (!value || extra !== undefined || seen.has(key)) return false;
    seen.add(key);
    if (key === 'account') {
      if (!validAccount(value)) return false;
    } else if (key === 'batch') {
      if (!idPattern.test(value)) return false;
    } else if (!['tracked', 'changes', 'through', 'candidates'].includes(key) ||
      !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return false;
  }
  return !seen.has('candidates') || seen.has('batch');
}

export function pageRange(total, requested = 1) {
  const pages = Math.ceil(total / size) || 1;
  const page = Math.min(pages, Number(requested));
  const start = (page - 1) * size;
  return { page, pages, total, start, end: Math.min(start + size, total) };
}

export function historyReader(db) {
  const countEntries = db.prepare('SELECT count(*) AS n FROM state_entries WHERE account = ?');
  const entries = db.prepare('SELECT subject, value FROM state_entries WHERE account = ? ORDER BY subject LIMIT ? OFFSET ?');
  const entry = db.prepare('SELECT subject, value FROM state_entries WHERE account = ? AND subject = ?');
  const count = db.prepare('SELECT count(*) AS n FROM state_events WHERE account = ?');
  const countForDid = db.prepare('SELECT count(*) AS n FROM state_events WHERE account = ? AND subject = ?');
  const events = db.prepare('SELECT value FROM state_events WHERE account = ? ORDER BY id DESC LIMIT ? OFFSET ?');
  const eventsForDid = db.prepare('SELECT value FROM state_events WHERE account = ? AND subject = ? ORDER BY id DESC LIMIT ? OFFSET ?');
  const owned = db.prepare(`SELECT 1 FROM state_entries WHERE account = ? AND json_extract(value, '$.provenance.run') = ?
    AND json_extract(value, '$.kind') IN ('owned','creating','deleting')
    UNION ALL SELECT 1 FROM state_entries WHERE account = ? AND json_extract(value, '$.mute.provenance.run') = ?
    AND json_extract(value, '$.mute.kind') = 'owned' LIMIT 1`);

  return (did, options) => {
    const subject = options.account;
    const one = subject && entry.all(did, subject);
    const tracked = pageRange(one ? one.length : countEntries.get(did).n, options.tracked);
    const rows = one || entries.all(did, size, tracked.start);
    const args = subject ? [did, subject] : [did];
    const total = (subject ? countForDid : count).get(...args).n;
    // Events are append-only. Pin the newest ordinal within this account/filter
    // so incoming blocks cannot move changes between pages or reveal global IDs.
    const through = Math.min(total, Number(options.through ?? total));
    const changes = pageRange(through, options.changes);
    const offset = total - through + changes.start;
    const values = (subject ? eventsForDid : events).all(...args, size, offset).map(row => JSON.parse(row.value));
    const runs = new Set(values.filter(event => ['blocked', 'muted'].includes(event.action)).map(event => event.provenance?.run));
    return {
      ...(subject ? { subject } : {}), tracked, changes, newer: total - through,
      entries: rows.map(row => ({ did: row.subject, ...JSON.parse(row.value) })),
      events: values, undoableRuns: [...runs].filter(run => run && owned.get(did, run, did, run)),
    };
  };
}
