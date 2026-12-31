import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { check } from './property.mjs';
import { fixture, owner, target } from './fixture.mjs';
import { decision } from '../actions.mjs';

const other = 'did:plc:other';
const third = 'did:plc:third';
const rule = (action, did = target, list) => ({ name: 'Test ' + action, subjects: [did], action, list });
const draft = action => ({ rules: [rule(action)] });
const activate = ['rules', 'activate', '-'];

function setup(t) {
  const test = fixture(t);
  const { repo } = test;
  const settings = new Map(), writes = [];
  repo.account = owner;
  repo.muteStates = async dids => new Map(dids.map(did => [did, { mask: settings.get(did) ?? 0 }]));
  repo.setMute = async (did, mask) => {
    assert.equal(repo.durable.mutes[did].kind, 'pending');
    writes.push([did, mask]);
    if (mask) settings.set(did, mask);
    else settings.delete(did);
  };
  return { ...test, settings, writes };
}

test('overlap is order independent, partial mutes combine without silencing original posts', () =>
  check(fc.property(fc.array(fc.constantFrom('block', 'mute', 'mute-reposts', 'mute-quotes'), { minLength: 1 }), values => {
    const expected = values.includes('block') ? 'block' : values.includes('mute') ? 'mute' :
      new Set(values).size === 2 ? 'mute-reposts-quotes' : values[0];
    const refs = values.map(moderation => ({ moderation }));
    assert.equal(decision(refs), expected);
    assert.equal(decision(refs.reverse()), expected);
  }), 200));

test('list defaults, explicit overrides, includes, legacy blocks and exclusions survive activation and mixed undo', async t => {
  const { command, run, repo, settings } = setup(t);
  const policy = { lists: [{ name: 'A', subjects: [target, owner, other], action: 'mute-reposts' },
    { name: 'B', includes: ['A'] }], allow: [other], rules: [
      rule('mute-quotes', target, 'A'), rule(undefined, third), rule('mute', third, 'A'),
      { name: 'Inherited', list: 'A', subjects: ['did:plc:fourth'] }] };
  await command(activate, policy);
  assert.equal((await run('rules', 'show')).lists[0].action, 'mute-reposts');
  await run('apply');
  assert.deepEqual([...repo.snapshot().subjects], [third]);
  assert.deepEqual(settings, new Map([[target, 3], ['did:plc:fourth', 1]]));
  const history = await run('history', 'page');
  assert.equal(history.lastRun.progress.muted, 2);
  assert.equal(history.entries.find(e => e.did === target).mute.kind, 'owned');
  await run('undo', history.lastRun.id);
  assert.equal(repo.records.size, 0);
  assert.equal(settings.get(target), 3, 'shared with B');
  assert.equal(repo.durable.mutes[target].kind, 'owned');
});

test('block-only grants still apply blocks without treating a missing mute grant as permission to block', async t => {
  const { command, run, repo, settings } = setup(t);
  repo.canMute = async () => false;
  await command(activate, { rules: [rule('mute'), rule('block', other)] });
  await run('tick');
  assert.deepEqual([...repo.snapshot().subjects], [other]);
  assert.equal(settings.size, 0);
  assert.ok((await run('history')).lastRun.progress.needsMuteGrant);
  repo.canMute = async () => true;
  await run('tick');
  assert.equal(settings.get(target), 7);
});

test('a missing mute grant defers ledger-only pruning and still allows reviewed blocks', async t => {
  const { command, run, repo, settings } = setup(t);
  await command(activate, draft('mute'));
  await run('apply');
  await command(activate, { rules: [rule('block', other)] });
  repo.canMute = async () => false;
  const read = repo.muteStates;
  repo.muteStates = async () => assert.fail('requested private settings without a grant');
  const review = await run('prune', 'preview');
  assert.deepEqual(review.changes.map(row => row.did), [other]);
  assert.equal(review.skipped[0].did, target);
  assert.equal(review.skipped[0].needsMuteGrant, true);
  await run('prune', 'apply', review.revision);
  assert.deepEqual([...repo.snapshot().subjects], [other]);
  assert.equal(settings.get(target), 7);
  assert.equal((await run('history')).lastRun.status, 'partial');
  const stale = await run('prune', 'preview');
  repo.canMute = async () => true;
  repo.muteStates = read;
  await assert.rejects(run('prune', 'apply', stale.revision), /changed/);
  const updated = await run('prune', 'preview');
  await run('prune', 'apply', updated.revision);
  assert.equal(settings.size, 0);
});

test('missing mute access permits list inspection and the block half of Undo, then resumes safely', async t => {
  const { command, run, repo, settings } = setup(t);
  await command(activate, { lists: [{ name: 'A' }], rules: [rule('mute', target, 'A'), rule('block', other, 'A')] });
  await run('apply');
  const runId = (await run('history')).lastRun.id;
  repo.canMute = async () => false;
  const report = await run('lists', 'inspect', 'A');
  assert.equal(report.releasable, 1);
  assert.equal(report.deferredMutes, 1);
  assert.match(report.members.find(member => member.did === target).muteWarning, /Enable muting/);
  await assert.rejects(run('undo', runId), /Enable muting/);
  assert.equal(repo.records.size, 0);
  assert.equal(settings.get(target), 7);
  assert.equal(repo.durable.pendingUndos[0].runId, runId);
  repo.canMute = async () => true;
  await run('undo', runId);
  assert.equal(repo.durable.pendingUndos?.length ?? 0, 0);
  assert.equal(settings.size, 0);
  assert.equal(repo.writes, 2);
});

test('release and undo restore manual scopes while keeping block ownership independent', async t => {
  const { command, run, settings, repo } = setup(t);
  settings.set(target, 1);
  const submit = action => command(['submit', '-'], { dids: [target], action });
  assert.equal((await submit('mute-reposts')).alreadyMuted, 1);
  await assert.rejects(run('release-mute', target), /no managed mute/);
  const scoped = await submit('mute-quotes');
  assert.equal(settings.get(target), 3);
  const full = await submit('mute');
  assert.equal(settings.get(target), 7);
  await run('undo', full.runId);
  assert.equal(settings.get(target), 3);
  assert.equal(repo.durable.mutes[target].provenance.run, scoped.runId);
  await submit('block');
  assert.ok(repo.automatedKey(target));
  await run('release-mute', target);
  assert.equal(settings.get(target), 1);
  assert.ok(repo.automatedKey(target));
  await run('release', target);
  assert.equal(repo.records.size, 0);
  assert.equal((await submit('mute')).held, 1);
  await run('resume-mute', target);
  await submit('mute');
  await run('keep-mute', target);
  await run('apply', '--prune');
  assert.equal(settings.get(target), 7);
  assert.equal(repo.durable.entries[target].kind, 'held');
});

test('outside edits, including races and ambiguous responses, are never automatically overwritten', async t => {
  const { command, run, repo, settings, writes } = setup(t);
  await command(activate, draft('mute'));
  const load = repo.muteStates;
  let reads = 0;
  repo.muteStates = dids => {
    if (++reads === 2) settings.set(target, 1);
    return load(dids);
  };
  await run('apply');
  assert.equal(writes.length, 0);
  assert.equal(repo.durable.mutes[target].kind, 'held');
  await run('resume-mute', target);
  await run('apply');
  settings.set(target, 2);
  await run('release-mute', target);
  assert.equal(settings.get(target), 2);
  assert.equal(repo.durable.mutes[target].kind, 'held');
  await run('resume-mute', target);
  const set = repo.setMute;
  repo.setMute = async (...args) => { await set(...args); throw Error('Lost response'); };
  await assert.rejects(run('apply'), /Lost response/);
  await run('apply');
  await run('apply', '--prune');
  assert.equal(repo.durable.mutes[target].kind, 'held');
  assert.equal(writes.length, 2);
  assert.equal(settings.get(target), 7);
});

test('resume only outstanding scoped actions after rate limit, never convert a pending mute to a block', async t => {
  const { preview, run, repo, command, makeDue, writes } = setup(t);
  const policy = { rules: [{ ...rule('mute-quotes'), subjects: [target, other] }] };
  await command(activate, policy);
  const id = await preview(policy);
  await run('rules', 'queue', id);
  const set = repo.setMute;
  repo.setMute = async (did, mask) => {
    if (did === other) throw Object.assign(Error('Slow down'), { httpStatus: 429 });
    await set(did, mask);
  };
  await run('recover');
  assert.deepEqual(writes, [[target, 2]]);
  repo.setMute = set;
  makeDue(id);
  await run('recover');
  assert.deepEqual(writes, [[target, 2], [other, 2]]);
  const next = draft('mute');
  await command(activate, next);
  await run('rules', 'queue', await preview(next));
  await command(activate, draft('block'));
  await run('recover');
  assert.equal(repo.records.size, 0);
  assert.equal(writes.length, 2);
});

test('scoped daemon submissions persist action and deduplicate only equivalent requests', async t => {
  const { command, run, settings, repo, writes } = setup(t);
  await command(activate, { lists: [{ name: 'A', action: 'mute' }], rules: [] });
  const send = body => command(['submit', '-', 'A'], body);
  const request = { dids: [target, target, owner], action: 'mute-reposts', requestId: 'one' };
  const receipt = await send(request);
  assert.equal(receipt.muted, 1);
  assert.equal(receipt.excluded, 1);
  assert.deepEqual(await send(request), receipt);
  await assert.rejects(send({ ...request, action: 'block' }), /requestId/);
  await assert.rejects(send({ ...request, action: 'unknown' }));
  assert.equal((await send({ dids: [other] })).muted, 1);
  await run('tick');
  assert.deepEqual(writes, [[target, 1], [other, 7]]);
  assert.equal(repo.records.size, 0);
  const report = await run('lists', 'inspect', 'A');
  assert.equal(report.releasable, 2);
  await run('lists', 'release', 'A', report.revision);
  assert.equal(settings.size, 0);
});

test('late retries cannot overwrite a newer daemon action on the same membership', async t => {
  const { command, run, repo, settings } = setup(t);
  await command(activate, { lists: [{ name: 'Late' }], rules: [] });
  const send = (requestId, action) => command(['submit', '-', 'Late'], { dids: [target], action, requestId });
  const write = repo.setMute;
  repo.setMute = async () => { throw Object.assign(Error('Slow down'), { httpStatus: 429 }); };
  await assert.rejects(send('first', 'mute'), /Slow down/);
  repo.setMute = write;
  await send('next', 'mute-quotes');
  await send('first', 'mute');
  await run('tick');
  assert.equal(settings.get(target), 2);
  assert.equal(repo.records.size, 0);
});

for (const mode of ['snapshot', 'mirror']) {
  test(mode + ' keeps the reviewed mute scope through queueing, verification and sync', async t => {
    const { run, repo, settings, command } = setup(t);
    const uri = 'at://' + other + '/app.bsky.graph.list/test';
    const list = { name: 'Imported', creator: { did: other }, uri, purpose: 'app.bsky.graph.defs#modlist', cid: 'v1' };
    const people = [target];
    repo.readFetch = async () => Response.json({ list, items: people.map((did, i) => ({
      uri: 'at://' + other + '/app.bsky.graph.listitem/' + i, subject: { did },
    })) });
    const report = await run('imports', 'preview', 'mute-quotes', uri);
    assert.equal(report.accounts.members[0].moderation, 'mute-quotes');
    assert.equal((await run('imports', mode, report.previewId)).queued, 1);
    const saved = await run('rules', 'show');
    const separate = await command(['rules', 'preview', '-', 'rule=Only'], { ...saved,
      rules: [{ name: 'Only', list: saved.lists[0].name, subjects: [third] }] });
    assert.deepEqual(separate.plan.map(row => row.did), [third]);
    await run('recover');
    assert.equal(settings.get(target), 2);
    people.push(third);
    if (mode === 'mirror') await run('imports', 'sync');
    await run('apply');
    assert.equal(settings.get(third), mode === 'mirror' ? 2 : undefined);
    const [coverage] = await run('imports', 'verify');
    assert.equal(coverage.muted, settings.size);
    assert.ok(coverage.verified);
    assert.equal(repo.records.size, 0);
  });
}

test('pruning a wider rule restores a standalone submission and its original undo ownership', async t => {
  const { command, run, repo, settings } = setup(t);
  const receipt = await command(['submit', '-'], { dids: [target], action: 'mute-reposts' });
  await command(activate, draft('mute'));
  await run('apply');
  assert.equal(settings.get(target), 7);
  await command(activate, draft('mute-quotes'));
  await run('apply');
  assert.equal(settings.get(target), 7, 'ordinary checks never narrow a mute');
  assert.equal((await run('plan', '--prune')).narrowing, true);
  await run('apply', '--prune');
  assert.equal(settings.get(target), 3);
  await command(activate, { rules: [] });
  await run('apply', '--prune');
  assert.equal(settings.get(target), 1);
  assert.equal(repo.durable.mutes[target].provenance.run, receipt.runId);
  await run('undo', receipt.runId);
  assert.equal(settings.size, 0);
});

test('generated sequences always preserve the initial manual mute when managed actions are released', () =>
  check(fc.asyncProperty(fc.constantFrom(0, 1, 2, 3, 7),
    fc.array(fc.constantFrom('mute', 'mute-reposts', 'mute-quotes', 'release'), { minLength: 1, maxLength: 18 }),
    async (baseline, sequence) => {
      const { command, run, settings, repo, close } = setup();
      try {
        if (baseline) settings.set(target, baseline);
        let expected = baseline;
        for (const action of sequence) {
          if (action === 'release') {
            if (expected !== baseline) {
              await run('release-mute', target);
              await run('resume-mute', target);
              expected = baseline;
            }
          } else {
            await command(['submit', '-'], { dids: [target], action });
            expected |= action === 'mute' ? 7 : action === 'mute-reposts' ? 1 : 2;
          }
          assert.equal(settings.get(target) ?? 0, expected);
          assert.equal(repo.records.size, 0);
        }
      } finally { close(); }
    }), 60));

test('rule= previews and applies only one rule even inside lists with competing sources', async t => {
  const { command, run, repo, settings } = setup(t);
  const scope = ['rules', 'preview', '-', 'rule=Selected'];
  const policy = { allow: [third], rules: [
    { name: 'Selected', list: 'Feed', subjects: [target, third, owner] },
    { name: 'Other', subjects: [target, other] },
  ], lists: [{ name: 'Feed', action: 'mute-reposts', subjects: [other] },
    { name: 'Parent', includes: ['Feed'], subjects: [target] }] };
  await command(activate, policy);
  const saved = await run('rules', 'show');
  const draft = { ...saved, rules: [saved.rules[0], { name: 'Unfinished', likesOf: ['not a link'] }] };
  const report = await command(scope, draft);
  assert.equal(report.rule, 'Selected');
  assert.deepEqual(report.plan.filter(row => row.action === 'allowed').map(row => row.did), [third, owner]);
  const creates = report.plan.filter(row => row.action === 'create');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].did, target);
  assert.equal(creates[0].moderation, 'mute-reposts');
  assert.deepEqual(creates[0].evidence.map(ref => ref.list).sort(), ['Feed', 'Parent']);
  assert.ok(creates[0].evidence.every(ref => ref.rule === 'Selected'));
  const all = await command(['rules', 'preview', '-'], saved);
  assert.equal(all.plan.filter(row => row.action === 'create' && !row.moderation).length, 2);
  assert.notEqual(all.previewId, report.previewId);
  await run('rules', 'once', report.previewId);
  assert.deepEqual(settings, new Map([[target, 1]]));
  assert.equal(repo.records.size, 0);
  assert.deepEqual(await run('rules', 'show'), saved);
  const disabled = structuredClone(draft);
  disabled.lists[0].enabled = false;
  assert.deepEqual((await command(scope, disabled)).plan, []);
  await assert.rejects(command(scope, { rules: [] }), /exactly one rule/);
  await assert.rejects(command(scope, { rules: [saved.rules[0], saved.rules[0]] }), /exactly one rule/);
  await assert.rejects(command([...scope.slice(0, -1), 'rule= '], draft));
  await assert.rejects(command([...scope, 'rule=Other'], draft));
  await assert.rejects(command(['rules', 'activate', '-', 'rule=Selected'], draft));
});

test('scoped approvals exclude saved daemon members even on the selected list', async t => {
  const { accounts, run, command, repo } = setup(t);
  await command(activate, { rules: [{ name: 'Only', list: 'L', subjects: [target] }], lists: [{ name: 'L' }] });
  await command(['submit', '-', 'L'], { dids: [other] });
  const saved = await run('rules', 'show');
  assert.ok(accounts.members(owner).some(row => row.did === other));
  const result = await command(['rules', 'preview', '-', 'rule=Only'], saved);
  assert.deepEqual(result.plan.map(row => row.did), [target]);
  assert.equal(repo.records.size, 1);
});

test('private mute waves recheck four at once and drain in-flight writes before reporting failure', async t => {
  const { command, run, repo, settings } = setup(t);
  const subjects = Array.from({ length: 10 }, (_, i) => 'did:plc:s' + i);
  await command(activate, { rules: [{ ...rule('mute-reposts'), subjects }] });
  const read = repo.muteStates, set = repo.setMute;
  const reads = [], started = [];
  let active = 0, peak = 0;
  repo.muteStates = async dids => {
    reads.push(dids);
    return read(dids);
  };
  repo.setMute = async (did, mask) => {
    started.push(did);
    peak = Math.max(peak, ++active);
    try {
      await Promise.resolve();
      if (did === subjects[0]) throw Object.assign(Error('Slow down'), { httpStatus: 429, retryAfter: 80 });
      if (did === subjects[1]) throw Object.assign(Error('Wait longer'), { httpStatus: 429, retryAfter: 110 });
      await new Promise(resolve => setImmediate(resolve));
      await set(did, mask);
    } finally {
      active--;
    }
  };
  await assert.rejects(run('apply'), { retryAfter: 110 });
  assert.equal(peak, 4);
  assert.equal(active, 0);
  assert.deepEqual(started, subjects.slice(0, 4));
  assert.deepEqual(reads.at(-1), started);
  assert.deepEqual([...settings.keys()], subjects.slice(2, 4));
  assert.deepEqual(Object.keys(repo.durable.mutes), subjects.slice(2, 4));
  repo.setMute = set;
  await run('apply');
  assert.equal(settings.size, 10);
  assert.equal((await run('history')).events.filter(row => row.action === 'muted').length, 10);
});

test('a change during the mute recheck protects that subject without dropping the rest of the wave', async t => {
  const { command, run, repo, settings, writes } = setup(t);
  const subjects = Array.from({ length: 9 }, (_, i) => 'did:plc:s' + i);
  await command(activate, { rules: [{ ...rule('mute-quotes'), subjects }] });
  const read = repo.muteStates;
  const waves = [];
  repo.muteStates = async dids => {
    if (dids.length < subjects.length) {
      waves.push(dids.length);
      if (dids.includes(subjects[5])) settings.set(subjects[5], 7);
    }
    return read(dids);
  };
  await run('apply');
  assert.deepEqual(waves, [4, 4, 1]);
  assert.equal(repo.durable.mutes[subjects[5]].kind, 'held');
  assert.equal(settings.get(subjects[5]), 7);
  assert.equal(writes.length, 8);
  assert.equal(repo.records.size, 0);
});
