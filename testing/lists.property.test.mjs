import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { due, scheduleRetry } from '../batches.mjs';
import { matches } from '../pds.mjs';
import { normalizePolicy } from '../policy.mjs';
import { check } from './property.mjs';

const base = { accountDid: 'did:plc:owner', pds: 'https://test.example', rules: [], allow: [] };
const names = ['Oak', 'Elm', 'Willow', 'Hazel'];
const people = ['did:plc:ada', 'did:plc:ben', 'did:plc:cam'];

test('nested lists equal the union of enabled sources with one explanation per route destination', async () => {
  const list = fc.record({
    enabled: fc.boolean(),
    subjects: fc.subarray(people),
    includes: fc.subarray(names),
    direct: fc.subarray(people),
    daemon: fc.subarray(people),
    likers: fc.subarray(people),
  });
  await check(fc.asyncProperty(fc.array(list, { minLength: 4, maxLength: 4 }), async inputs => {
    const lists = inputs.map(({ enabled, subjects, includes }, i) => ({
      name: names[i], enabled, subjects, includes: includes.filter(child => names.indexOf(child) < i),
    }));
    const rules = inputs.map(({ direct }, i) => ({
      name: 'R' + i, list: names[i], subjects: direct, likesOf: ['at://did:plc:author/app.bsky.feed.post/' + i],
    }));
    const submissions = inputs.flatMap(({ daemon }, i) => daemon.map(did => ({ list: names[i], did, run: 'daemon' })));
    const policy = await normalizePolicy(base, { lists, rules });
    const matched = await matches(policy, async post => inputs[Number(post.at(-1))].likers, { submissions });
    const expected = new Map();
    for (const [i, source] of inputs.entries()) {
      const members = new Set();
      if (source.enabled) {
        for (const did of [...source.direct, ...source.subjects, ...source.daemon, ...source.likers]) members.add(did);
        for (const child of lists[i].includes) for (const did of expected.get(child)) members.add(did);
      }
      expected.set(names[i], members);
      assert.deepEqual(new Set([...matched].filter(([, refs]) => refs.some(ref => ref.list === names[i]))
        .map(([did]) => did)), members);
    }
    for (const refs of matched.values()) assert.equal(new Set(refs.map(row => JSON.stringify(row))).size, refs.length);
  }), 180);
});

test('rejects dangling rules, unknown lists and cycles, even through disabled lists', async () => {
  await assert.rejects(normalizePolicy(base, { rules: [{ name: 'A', list: 'missing' }] }), /existing list/);
  await assert.rejects(normalizePolicy(base, { rules: [], lists: [{ name: 'A', includes: ['B'] }] }), /existing list/);
  await assert.rejects(normalizePolicy(base, { rules: [], lists: [
    { name: 'A', includes: ['B'] }, { name: 'B', enabled: false, includes: ['A'] },
  ] }), /indirectly/);
});

test('job delays persist, double up to one hour, respect retry-after, and suspend authorization failures', () => {
  const job = {};
  assert.equal(due(job), false);
  job.runId = 'batch';
  assert.equal(due(job), true);
  let now = Date.now();
  for (const delay of [30, 60, 120, 240, 480, 960, 1920, 3600, 3600]) {
    scheduleRetry(job, { httpStatus: 503 }, now);
    now += delay * 1000;
    assert.equal(due(JSON.parse(JSON.stringify(job)), now - 1), false);
    assert.equal(due(job, now), true);
  }
  scheduleRetry(job, { httpStatus: 429, retryAfter: 7200 }, now);
  assert.equal(due(job, now + 7199999), false);
  scheduleRetry(job, { httpStatus: 401 }, now);
  assert.equal(due(job, Infinity), false);
  assert.equal(job.suspended, 'authorization');
  scheduleRetry(job, { httpStatus: 400 }, now);
  assert.equal(job.suspended, 'manual');
});
