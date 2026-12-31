// Functional audit of ba6d00c. All DIDs, lists, mutes and writes are local fixtures.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, owner, target } from './fixture.mjs';

const second = 'did:plc:bob';
const source = 'did:plc:owner2';
const uri = 'at://' + source + '/app.bsky.graph.list/x';
const rule = (action = 'block') => ({ name: 'Books', subjects: [target], action });
const list = (name, action, subjects = []) => ({ name, action, subjects });

function setup(t) {
  const f = fixture(t);
  const { command, repo } = f;
  const settings = new Map();
  const members = new Set([target]);
  repo.account = owner;
  repo.muteStates = async dids => new Map(dids.map(did => [did, { mask: settings.get(did) ?? 0 }]));
  repo.setMute = async (did, mask) => mask ? settings.set(did, mask) : settings.delete(did);
  repo.readFetch = async () => Response.json({
    list: { name: 'Source', creator: { did: source }, uri, purpose: 'app.bsky.graph.defs#modlist', cid: 'v1' },
    items: [...members].map((did, i) => ({
      uri: 'at://' + source + '/app.bsky.graph.listitem/i' + i, subject: { did },
    })),
  });
  const activate = (rules, lists = [], allow = []) =>
    command(['rules', 'activate', '-'], { rules, lists, allow });
  const submit = (action, name, requestId, dids = [target]) =>
    command(['submit', '-', ...(name ? [name] : [])], { action, requestId, dids });
  return { ...f, activate, members, settings, submit };
}

for (const single of [true, false]) {
  test('audit: omitted allow preserves saved exemptions in ' + (single ? 'one rule' : 'full preview'), async t => {
    const { activate, command } = setup(t);
    await activate([], [], [target]);
    const preview = await command(['rules', 'preview', '-', ...(single ? ['rule=Books'] : [])], { rules: [rule()] });
    assert.equal(preview.plan.find(r => r.did === target).action, 'allowed');
    assert.equal(preview.previewId, undefined);
  });
}

for (const viaEditor of [false, true]) {
  test('audit: skipping an import member cancels ' + (viaEditor ? 'an editor approval' : 'the initial import approval'), async t => {
    const { run, preview, repo } = setup(t);
    const result = await run('imports', 'snapshot', uri);
    if (viaEditor) {
      await run('rules', 'discard', result.jobId);
      const id = await preview(await run('rules', 'show'));
      await run('rules', 'queue', id);
    }
    await run('imports', 'skip', 'Source', target);
    assert.deepEqual((await run('imports', 'exceptions', 'Source')).subjects, [target]);
    await run('recover');
    assert.equal(repo.records.size, 0, 'a skipped member was blocked');
  });
}

test('audit: a removed daemon member no longer supplies an approved editor match', async t => {
  const { activate, submit, repo, preview, run, accounts } = setup(t);
  await activate([], [list('Books', 'block')]);
  repo.fault = { number: 0, phase: 'before' };
  await assert.rejects(submit('block', 'Books'), /Interrupted write/);
  repo.fault = undefined;
  const id = await preview(await run('rules', 'show'));
  await run('rules', 'queue', id);
  await run('lists', 'remove', 'Books', target);
  assert.deepEqual(accounts.members(owner), []);
  await run('recover');
  assert.equal(repo.records.size, 0, 'removed membership triggered a block');
});

test('audit: releasing a mute list leaves another list’s block intact', async t => {
  const { activate, repo, run } = setup(t);
  await activate([], [list('Old', 'block', [target])]);
  await run('apply');
  const key = repo.automatedKey(target);
  assert.ok(key);
  await activate([], [list('New', 'mute', [target])]);
  const { revision } = await run('lists', 'inspect', 'New');
  await run('lists', 'release', 'New', revision);
  assert.equal(repo.automatedKey(target), key);
});

test('audit: releasing a wider list mute preserves a separate unlisted submission', async t => {
  const { submit, activate, settings, run } = setup(t);
  await submit('mute-reposts');
  await activate([], [list('Books', 'mute', [target])]);
  await run('apply');
  assert.equal(settings.get(target), 7);
  const { revision } = await run('lists', 'inspect', 'Books');
  await run('lists', 'release', 'Books', revision);
  assert.equal(settings.get(target), 1);
});

for (const first of ['submit', 'rule']) {
  test('audit: prune keeps only the independent quote mute when first source is ' + first, async t => {
    const { activate, run, submit, settings } = setup(t);
    if (first === 'submit') await submit('mute-quotes');
    await activate([rule('mute-reposts')]);
    await run('apply');
    if (first === 'rule') await submit('mute-quotes');
    assert.equal(settings.get(target), 3);
    await activate([]);
    await run('apply', '--prune');
    assert.equal(settings.get(target), 2);
  });
}

test('audit: retry receipt classifies each DID exactly once after a removal', async t => {
  const { activate, repo, run, submit } = setup(t);
  await activate([], [list('Books', 'block')]);
  repo.fault = { number: 1, phase: 'before' };
  const submitBoth = () => submit('block', 'Books', 'two', [target, second]);
  await assert.rejects(submitBoth(), /Interrupted write/);
  assert.ok(repo.automatedKey(target));
  await run('lists', 'remove', 'Books', target);
  const result = await submitBoth();
  assert.equal(result.created + result.held + result.excluded + result.alreadyBlocked, result.received);
});

test('audit: a missing mute profile leaves a retry or a durable explanation', async t => {
  const { run, repo, preview, settings } = setup(t);
  const id = await preview({ rules: [rule('mute')] });
  await run('rules', 'queue', id);
  repo.muteStates = async () => new Map();
  await run('recover');
  assert.equal(settings.size, 0);
  const history = await run('history');
  assert.ok(history.interruptedBatches.length || history.events.some(e => e.did === target) ||
    history.lastRun?.error || history.lastRun?.progress?.skipped,
    'complete with no pending work, action or skip explanation');
});

test('audit: omitting allow preserves it on activation and an empty array clears it', async t => {
  const { activate, command, run } = setup(t);
  await activate([], [], [target]);
  await command(['rules', 'activate', '-'], { rules: [rule()] });
  assert.deepEqual((await run('rules', 'show')).allow, [target]);
  await command(['rules', 'activate', '-'], { rules: [rule()], allow: [] });
  assert.deepEqual((await run('rules', 'show')).allow, []);
});

test('audit: a mirror removal invalidates an unapproved preview and never revives older approvals', async t => {
  const { preview, run, repo, members } = setup(t);
  const initial = await run('imports', 'mirror', uri);
  await run('rules', 'discard', initial.jobId);
  const approved = await preview(await run('rules', 'show'));
  await run('rules', 'queue', approved);
  const unapproved = await preview(await run('rules', 'show'));
  members.delete(target);
  await run('imports', 'sync');
  members.add(target);
  await run('imports', 'sync');
  await assert.rejects(run('rules', 'queue', unapproved), /Preview the rules again/);
  await run('recover');
  assert.equal(repo.records.size, 0);
  await run('tick');
  assert.ok(repo.automatedKey(target), 'current rules can match again on a later check');
});

test('audit: withdrawing an import leaves separately approved block evidence', async t => {
  const { activate, preview, run, repo } = setup(t);
  const initial = await run('imports', 'snapshot', uri);
  await run('rules', 'discard', initial.jobId);
  const saved = await run('rules', 'show');
  await activate([rule()], saved.lists);
  const id = await preview(await run('rules', 'show'));
  await run('rules', 'queue', id);
  await run('imports', 'skip', 'Source', target);
  await run('recover');
  assert.ok(repo.automatedKey(target));
  const evidence = repo.durable.entries[target].provenance.evidence;
  assert.deepEqual(evidence.map(ref => ref.rule), ['Books']);
  assert.ok(evidence.every(ref => ref.uri === undefined));
});

test('audit: withdrawing the block source cannot turn an approved block into a mute', async t => {
  const { activate, preview, run, repo, settings } = setup(t);
  const initial = await run('imports', 'snapshot', uri);
  await run('rules', 'discard', initial.jobId);
  const saved = await run('rules', 'show');
  await activate([rule('mute')], saved.lists);
  const id = await preview(await run('rules', 'show'));
  await run('rules', 'queue', id);
  await run('imports', 'skip', 'Source', target);
  await run('recover');
  assert.equal(repo.records.size, 0);
  assert.equal(settings.size, 0);
});

test('audit: release counts block and mute sharing separately', async t => {
  const { activate, repo, settings, run } = setup(t);
  await activate([], [list('Mute', 'mute', [target])]);
  await run('apply');
  await activate([], [list('Mute', 'mute', [target]), list('Block', 'block', [target])]);
  await run('apply');
  const { revision, releasable } = await run('lists', 'inspect', 'Block');
  assert.equal(releasable, 1);
  await run('lists', 'release', 'Block', revision);
  assert.equal(repo.records.size, 0);
  assert.equal(settings.get(target), 7);
});

for (const first of ['submit', 'list']) {
  test('audit: list release preserves ownership of an independent scope when first source is ' + first, async t => {
    const { activate, submit, settings, repo, run } = setup(t);
    const send = () => submit('mute-quotes');
    let receipt;
    if (first === 'submit') receipt = await send();
    await activate([], [list('Books', 'mute-reposts', [target])]);
    await run('apply');
    if (first === 'list') receipt = await send();
    assert.equal(settings.get(target), 3);
    const { releasable, revision } = await run('lists', 'inspect', 'Books');
    assert.equal(releasable, 1);
    await run('lists', 'release', 'Books', revision);
    assert.equal(settings.get(target), 2);
    await run('tick');
    assert.equal(settings.get(target), 2, 'the list stays on hold');
    await run('resume-mute', target);
    assert.equal(repo.durable.mutes[target].provenance.run, receipt.runId);
    await run('undo', receipt.runId);
    assert.equal(settings.size, 0);
  });
}

test('partial post failure permits invariant additions and defers all pruning', async t => {
  const { activate, run, repo, settings } = setup(t);
  const knownMute = 'did:plc:reader';
  const incompleteLike = 'did:plc:incomplete';
  const post = 'at://did:plc:owner2/app.bsky.feed.post/quiet';
  let failed = true, reads = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.searchParams.get('uri'), post);
    reads++;
    if (!failed) return Response.json({ likes: [] });
    if (url.searchParams.has('cursor')) return Response.json({ error: 'NotFound' }, { status: 404 });
    return Response.json({ likes: [{ actor: { did: incompleteLike } }], cursor: 'next' });
  });
  await activate([rule()]);
  await run('apply');
  await activate([{ name: 'Direct block', subjects: [second] },
    { name: 'Quiet reader', subjects: [knownMute], action: 'mute-reposts' },
    { name: 'Post blocks', likesOf: [post] }, { name: 'Same post', likesOf: [post], action: 'mute' }]);
  await run('apply', '--prune');
  assert.equal(reads, 2, 'one complete attempt for the shared source');
  assert.deepEqual([...repo.snapshot().subjects].sort(), [target, second].sort());
  assert.equal(settings.size, 0, 'a missing block source could override the mute');
  const { lastRun } = await run('history');
  assert.equal(lastRun.status, 'partial');
  assert.deepEqual(lastRun.unavailable.map(({ rule }) => rule), ['Post blocks', 'Same post']);
  assert.ok(lastRun.unavailable.every(item => item.post === post && item.reason.includes('HTTP 404')));
  failed = false;
  await run('apply', '--prune');
  assert.deepEqual([...repo.snapshot().subjects], [second]);
  assert.equal(settings.get(knownMute), 1);
});

test('previews deduplicate by revision and expire independently of approved jobs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 30) });
  const { preview, run, repo, accounts, activate } = setup(t);
  const policy = { rules: [rule()] };
  const id = await preview(policy);
  assert.equal(await preview(policy), id);
  const queued = await preview({ rules: [{ ...rule(), name: 'Approved', subjects: [second] }] });
  await run('rules', 'queue', queued);
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  assert.equal(accounts.preview(owner, id), null);
  assert.ok(accounts.preview(owner, queued)?.runId);
  await assert.rejects(run('rules', 'once', id), /Preview the rules again/);
  const fresh = await preview(policy);
  assert.notEqual(fresh, id);
  assert.equal(accounts.load(owner, { includePreviews: true }).state.previews[id], undefined);
  await run('recover');
  assert.deepEqual([...repo.snapshot().subjects], [second]);
  await activate([rule('mute')]);
  const next = await preview(policy);
  assert.notEqual(next, fresh);
});

test('saved membership pages share the full release revision and coverage pages share full counts', async t => {
  const { activate, run, repo, members } = setup(t);
  const people = Array.from({ length: 60 }, (_, i) => 'did:plc:reader' + String(i).padStart(3, '0'));
  await activate([], [list('Readers', 'block', [...people].reverse())]);
  await run('apply');
  const [first, middle, last] = await Promise.all(['1', '2', '10'].map(page => run('lists', 'inspect', 'Readers', page)));
  assert.deepEqual([...first.members, ...middle.members, ...last.members].map(item => item.did), people);
  for (const page of [first, middle, last]) {
    assert.equal(page.range.total, 60);
    assert.equal(page.releasable, 60);
    assert.equal(page.revision, first.revision);
  }
  await run('lists', 'release', 'Readers', last.revision);
  assert.equal(repo.records.size, 0);

  const missing = people.map(did => did + 'x');
  members.clear();
  for (const did of missing) members.add(did);
  await run('imports', 'snapshot', 'disabled', uri);
  const coverage = await run('imports', 'coverage', '3', 'Source');
  assert.equal(coverage[0].ranges.missing.total, 60);
  assert.deepEqual(coverage[0].missing, missing.slice(50));
  assert.deepEqual((await run('imports', 'verify', 'Source'))[0].missing, missing);
});

test('recreating a list invalidates its old release, membership edits and cached pages', async t => {
  const { activate, submit, run, repo } = setup(t);
  const readers = Array.from({ length: 26 }, (_, i) => 'did:plc:reader' + i);
  const lists = [list('Books', 'block', readers)];
  await activate([], lists);
  await submit('block', 'Books');
  await run('apply');
  const first = await run('lists', 'inspect', 'Books', '1');
  assert.equal(first.releasable, 27);
  await activate([]);
  await activate([], lists);
  await submit('block', 'Books');
  await assert.rejects(run('lists', 'inspect', 'Books', '2', 'snapshot=' + first.snapshotId), /Membership changed/);
  await assert.rejects(run('lists', 'release', 'Books', first.revision), /changed/);
  await assert.rejects(run('lists', 'remove', 'Books', target, first.membershipRevision), /Membership changed/);
  assert.equal(repo.records.size, 27);
  const fresh = await run('lists', 'inspect', 'Books');
  assert.equal(fresh.releasable, 27);
  assert.ok((await run('lists', 'remove', 'Books', target, fresh.membershipRevision)).removed);
});

test('mirror changes invalidate obsolete membership edits but an unchanged sync preserves them', async t => {
  const { run, members } = setup(t);
  await run('imports', 'mirror', 'disabled', uri);
  const first = await run('lists', 'inspect', 'Source');
  await run('imports', 'sync', 'Source');
  assert.equal((await run('lists', 'inspect', 'Source')).membershipRevision, first.membershipRevision);
  members.add(second);
  await run('imports', 'sync', 'Source');
  await assert.rejects(run('imports', 'skip', 'Source', target, first.membershipRevision), /Membership changed/);
  const latest = await run('lists', 'inspect', 'Source');
  await run('imports', 'skip', 'Source', target, latest.membershipRevision);
  assert.deepEqual((await run('imports', 'exceptions', 'Source')).subjects, [target]);
});
