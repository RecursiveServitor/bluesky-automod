import test from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { check } from './property.mjs';
import { fixture, target } from './fixture.mjs';

const manual = fc.constantFrom(0, 1, 2, 3, 7);
const author = 'did:plc:author';
const post = 'at://' + author + '/app.bsky.feed.post/p';

function muted(baseline) {
  const f = fixture();
  let actual = baseline;
  f.repo.muteStates = async dids => new Map(dids.map(did => [did, { mask: actual }]));
  f.repo.setMute = async (did, mask) => {
    assert.equal(did, target);
    assert.equal(mask & baseline, baseline, 'every intermediate write preserves the manual baseline');
    actual = mask;
  };
  return { ...f, current: () => actual };
}

test('overlapping partial mutes release exactly the selected list across renames and rechecks', async () => {
  await check(fc.asyncProperty(manual, fc.boolean(), fc.boolean(), fc.boolean(),
    async (baseline, reversed, rename, releaseQuotes) => {
      const { run, command, close, current } = muted(baseline);
      try {
        const lists = ['mute-reposts', 'mute-quotes'].map(action => ({ name: action, action, subjects: [target] }));
        if (reversed) lists.reverse();
        await command(['rules', 'activate', '-'], { rules: [], lists });
        await run('apply');
        assert.equal(current(), baseline | 3);
        let name = releaseQuotes ? 'mute-quotes' : 'mute-reposts';
        if (rename) {
          await run('lists', 'rename', name, 'Renamed');
          name = 'Renamed';
        }
        const report = await run('lists', 'inspect', name);
        const expected = baseline | (releaseQuotes ? 1 : 2);
        assert.equal(report.releasable, Number(expected !== current()));
        await run('lists', 'release', name, report.revision);
        assert.equal(current(), expected);
        await run('tick');
        assert.equal(current(), expected);
      } finally { close(); }
    }), 40);
});

test('stateful list edits, renames, outages and pruning agree with a separate mute model', async t => {
  let available = true;
  t.mock.method(globalThis, 'fetch', async () => available
    ? Response.json({ likes: [] }) : Response.json({ error: 'NotFound' }, { status: 404 }));
  const step = fc.constantFrom('toggle reposts', 'toggle quotes', 'rename', 'outage', 'restore', 'tick', 'prune');
  await check(fc.asyncProperty(manual, fc.array(step, { minLength: 4, maxLength: 24 }), async (baseline, sequence) => {
    const { run, command, close, current, repo } = muted(baseline);
    const model = { wanted: 3, remote: baseline, name: 'Reposts' };
    available = true;
    const save = () => command(['rules', 'activate', '-'], {
      lists: [{ name: model.name, action: 'mute-reposts', subjects: model.wanted & 1 ? [target] : [] },
        { name: 'Quotes', action: 'mute-quotes', subjects: model.wanted & 2 ? [target] : [] }],
      rules: [{ name: 'Watch', likesOf: [post] }],
    });
    try {
      await save();
      for (const op of sequence) {
        if (op.startsWith('toggle')) {
          model.wanted ^= op === 'toggle quotes' ? 2 : 1;
          await save();
        } else if (op === 'rename') {
          const next = model.name === 'Reposts' ? 'Other' : 'Reposts';
          await run('lists', 'rename', model.name, next);
          model.name = next;
        } else if (op === 'outage' || op === 'restore') {
          available = op === 'restore';
        } else if (op === 'prune') {
          const review = await run('prune', 'preview');
          await run('prune', 'apply', review.revision);
          if (available) model.remote = baseline | model.wanted;
        } else {
          await run('tick');
          if (available) model.remote |= model.wanted;
        }
        assert.equal(current(), model.remote, op);
        assert.equal(repo.records.size, 0);
      }
    } finally { close(); }
  }), 55);
});

test('undo retries after failed reads and lost delete responses never recreate cancelled candidates', async t => {
  let broken;
  t.mock.method(globalThis, 'fetch', async () => broken
    ? Response.json({ error: 'NotFound' }, { status: 404 }) : Response.json({ likes: [] }));
  await check(fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.constantFrom('before', 'after'),
    fc.array(fc.constantFrom('recover', 'retry', 'pause', 'unpause', 'inspect'), { maxLength: 10 }),
    async (n, phase, sequence) => {
      const { run, command, close, repo, preview } = fixture();
      try {
        await command(['rules', 'activate', '-'], { lists: [{ name: 'Group' }],
          rules: [{ name: 'Source', likesOf: [post], list: 'Group' }] });
        const subjects = Array.from({ length: n + 2 }, (_, i) => 'did:plc:u' + i);
        const id = await preview({ lists: [], rules: [{ name: 'Once', subjects }] });
        const { runId } = await run('rules', 'queue', id);
        repo.fault = { number: n, phase: 'before' };
        await run('recover');
        broken = true;
        await assert.rejects(run('undo', runId), /Undo incomplete/);
        for (const op of sequence) {
          if (op === 'retry') await assert.rejects(run('undo', runId), /Undo incomplete/);
          else if (op === 'inspect') await run('lists', 'inspect', 'Group');
          else await run(op);
          assert.equal(repo.records.size, n);
          const history = await run('history');
          assert.equal(history.pendingUndos[0].runId, runId);
          assert.equal(history.interruptedBatches.length, 0);
        }
        broken = false;
        repo.fault = { number: repo.writes, phase };
        await assert.rejects(run('undo', runId), /Interrupted write/);
        await run('undo', runId);
        assert.equal(repo.records.size, 0);
        assert.equal(repo.changes.filter(x => x.action === 'create').length, n);
        assert.equal((await run('history')).pendingUndos, undefined);
      } finally { close(); }
    }), 35);
});
