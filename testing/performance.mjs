// Run with node testing/performance.mjs [account-count]. No network or user data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { runCommand } from '../commands.mjs';
import { matches } from '../pds.mjs';
import { accountStore } from '../state.mjs';
import { owner } from './fixture.mjs';

const size = Number(process.argv[2] ?? 10000);
assert.ok(Number.isSafeInteger(size) && size >= 100);
const people = Array.from({ length: size }, (_, i) => 'did:plc:user' + String(i).padStart(8, '0'));
const list = 'Readers';
const subjects = new Set(people);
const records = new Map();
const repo = {
  uri: key => 'at://' + owner + '/app.bsky.graph.block/' + key,
  snapshot: () => ({ records, subjects, commit: 'unchanged' }),
};
const entries = {};
const history = [];
for (const [i, did] of people.entries()) {
  const key = String(i);
  const provenance = { run: randomUUID(), kind: 'submit', evidence: [{ list, rule: 'Daemon submission', kind: 'daemon', source: list }] };
  const entry = { kind: 'owned', key, cid: 'record-' + i, rules: ['Daemon submission'], provenance };
  records.set(repo.uri(key), { cid: entry.cid, value: { subject: did } });
  entries[did] = entry;
  history.push({ action: 'blocked', did, provenance });
}
const db = new DatabaseSync(':memory:');
const accounts = accountStore(db);
accounts.importAccount(owner, JSON.stringify({ accountDid: owner, pds: 'https://test.example', rules: [] }),
  { entries, history, activePolicy: { rules: [], lists: [{ name: list, subjects: people, enabled: true, includes: [] }] } });
async function command(args, input) {
  const results = [];
  await runCommand(args, { accounts, expectedAccount: owner, makePds: () => repo,
    inputText: JSON.stringify(input), emit: row => results.push(row) });
  return results[0];
}

async function measure(label, work) {
  await work();
  const times = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    await work();
    times.push(performance.now() - start);
  }
  console.log(label.padEnd(34), times.sort((a, b) => a - b)[3].toFixed(2), 'ms');
}

console.log(process.version, size, 'tracked accounts and distinct runs, median of seven warm samples');
const request = { dids: [people[0]], requestId: 'repeat' };
await measure('One-account submission', async () => {
  assert.equal((await command(['submit', '-'], { dids: request.dids })).alreadyBlocked, 1);
});
await measure('Idempotent receipt replay', async () => {
  assert.equal((await command(['submit', '-'], request)).alreadyBlocked, 1);
});
await measure('No-change scheduled check', async () => {
  assert.equal((await command(['tick'])).action, 'owned');
});
await measure('Grouped history', async () => {
  assert.equal((await command(['history', 'page', 'group=runs'])).events.length, 25);
});
const subset = { rules: [{ name: 'One', subjects: [people[0]] }] };
await measure('Single rule preview', async () => {
  const result = await command(['rules', 'preview', '-', 'rule=One'], subset);
  assert.equal(result.plan.length, 1);
});
const report = await command(['lists', 'inspect', list, '1']);
await measure('Saved membership page 2', async () => {
  const page = await command(['lists', 'inspect', list, '2', 'snapshot=' + report.snapshotId]);
  assert.equal(page.members[0].did, people[25]);
});
const draft = { rules: [{ name: 'Queue', subjects: people.map(did => did + 'q') }] };
const { previewId } = await command(['rules', 'preview', '-'], draft);
await command(['rules', 'queue', previewId]);
await measure('History with pending batch', async () => {
  const page = await command(['history', 'page']);
  assert.equal(page.interruptedBatches[0].candidates.total, size);
});
await measure('Scheduler queue discovery', () => assert.deepEqual(accounts.dueAccounts(), [owner]));
db.close();
const posts = Array.from({ length: 12 }, (_, i) => 'at://' + owner + '/app.bsky.feed.post/' + i);
await measure('12 posts at 10 ms per read', async () => {
  const result = await matches({ rules: [{ name: 'Posts', likesOf: posts }] }, async () => {
    await delay(10);
    return [people[0]];
  });
  assert.deepEqual(result.get(people[0]).map(ref => ref.post), posts);
});
