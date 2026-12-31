import { didPattern, validAccount } from './pds.mjs';
import { idPattern } from './review.mjs';

export const pageSize = 25;
const size = pageSize;
const writes = "json_extract(value, '$.action') IN ('blocked','muted')";
// Use the identical expression for SQLite's covering index and GROUP BY.
export const historyGroup = 'CASE WHEN run IS NOT NULL AND ' + writes + ' THEN run ELSE id END';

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
    } else if (key === 'group') {
      if (value !== 'runs') return false;
    } else if (key === 'batch' || key === 'run') {
      if (!idPattern.test(value)) return false;
    } else if (!['tracked', 'changes', 'through', 'candidates'].includes(key) ||
      !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return false;
  }
  return !(seen.has('group') && seen.has('run')) && (!seen.has('candidates') || seen.has('batch'));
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
  // A release can carry the original write's run ID as provenance. Only
  // group the successful writes. Keep later manual overrides chronological.
  function reader(subject, run) {
    const where = 'account = ?' + (subject ? ' AND subject = ?' : '') + (run ? ' AND run = ? AND ' + writes : '');
    return {
      count: db.prepare('SELECT count(*) AS n FROM state_events WHERE ' + where),
      rows: db.prepare('SELECT value FROM state_events WHERE ' + where + ' ORDER BY id DESC LIMIT ? OFFSET ?'),
      groups: !run && db.prepare(`WITH groups AS (
          SELECT max(id) AS latest, count(*) AS n, sum(json_extract(value,'$.action') = 'blocked') AS blocked
          FROM state_events WHERE ${where}
            AND id <= (SELECT id FROM state_events WHERE ${where} ORDER BY id DESC LIMIT 1 OFFSET ?)
          GROUP BY ${historyGroup}
        )
        SELECT *, count(*) OVER () AS total FROM groups ORDER BY latest DESC LIMIT ? OFFSET ?`),
    };
  }
  // Events are append-only. A pinned page's group boundaries never move,
  // even when new writes land. Retain only IDs and counts, never ownership,
  // evidence or complete event records. Recheck Undo availability each time.
  const recent = new Map();
  const byId = db.prepare('SELECT value FROM state_events WHERE account = ? AND id = ?');
  function grouped(feed, args, through, offset, start) {
    const key = JSON.stringify([args, through, start]);
    if (recent.has(key)) return recent.get(key);
    const groups = feed.groups.all(...args, ...args, offset, size, start);
    if (recent.size >= 32) recent.delete(recent.keys().next().value);
    recent.set(key, groups);
    return groups;
  }
  const allEvents = { all: reader(false, false), account: reader(true, false) };
  const runEvents = { all: reader(false, true), account: reader(true, true) };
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
    if (options.run) args.push(options.run);
    const feed = (options.run ? runEvents : allEvents)[subject ? 'account' : 'all'];
    const total = feed.count.get(...args).n;
    // Events are append-only. Pin the newest ordinal within this account/filter
    // so incoming blocks cannot move changes between pages or reveal global IDs.
    const through = Math.min(total, Number(options.through ?? total));
    let changes = pageRange(through, options.changes);
    let values;
    if (options.group === 'runs') {
      const read = start => grouped(feed, args, through, total - through, start);
      let groups = read(changes.start);
      if (!groups.length && changes.start) groups = read(0);
      const range = pageRange(groups[0]?.total ?? 0, options.changes);
      if (range.start !== changes.start && range.start) groups = read(range.start);
      changes = { ...range, through };
      values = groups.map(({ latest, n, blocked }) => {
        const event = JSON.parse(byId.get(did, latest).value);
        if (event.provenance?.run && ['blocked', 'muted'].includes(event.action)) {
          event.group = { blocked, muted: n - blocked };
        }
        return event;
      });
    } else {
      const offset = total - through + changes.start;
      values = feed.rows.all(...args, size, offset).map(row => JSON.parse(row.value));
    }
    const runs = new Set(values.filter(event => ['blocked', 'muted'].includes(event.action)).map(event => event.provenance?.run));
    return {
      ...(subject ? { subject } : {}), tracked, changes, newer: total - through,
      entries: rows.map(row => ({ did: row.subject, ...JSON.parse(row.value) })),
      events: values, undoableRuns: [...runs].filter(run => run && owned.get(did, run, did, run)),
    };
  };
}
