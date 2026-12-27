import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { normalizePolicy, policyOf } from '../policy.mjs';
import { readConfig, targets } from '../pds.mjs';
import { check } from './property.mjs';

const account = 'did:plc:owner';
const rows = [
  ['a.example', 'did:plc:a'],
  ['b.example', 'did:plc:b'],
  ['case-up.example', 'did:web:case.example:Team'],
  ['case-down.example', 'did:web:case.example:team'],
  ['owner.example', account],
];
const accounts = rows.map(row => row[1]);
const posts = accounts.slice(0, 3).map((did, i) => 'at://' + did + '/app.bsky.feed.post/key' + i);
const people = fc.array(fc.constantFrom(...accounts), { maxLength: 8 });
const referenced = fc.array(fc.constantFrom(...posts), { maxLength: 6 });
const base = { accountDid: account, handle: 'owner.example', pds: 'https://pds.example', rules: [], allow: [] };

function orderedMatches(result) {
  return [...result].map(([did, rules]) => [did, [...rules].sort()]).sort(([a], [b]) => a.localeCompare(b));
}

test('likes, explicit matches, allowlisting and rule permutations follow set semantics', async () => {
  const policies = fc.array(fc.record({ subjects: people, likesOf: referenced }), { maxLength: 6 });
  const inventories = fc.tuple(...posts.map(() => people));
  await check(fc.asyncProperty(policies, inventories, people, async (policy, inventory, allow) => {
    const likes = new Map(posts.map((post, index) => [post, inventory[index]]));
    const rules = policy.map((rule, index) => ({ name: 'rule-' + index, ...rule }));
    const expected = new Map(accounts.filter(did => did !== account && !allow.includes(did)).map(did => [did,
      new Set(rules.filter(({ subjects, likesOf }) =>
        subjects.includes(did) || likesOf.some(post => likes.get(post).includes(did))).map(rule => rule.name))]));
    for (const [did, rules] of expected) if (rules.size === 0) expected.delete(did);

    const counts = new Map();
    const actual = await targets({ accountDid: account, rules, allow }, async post => {
      counts.set(post, (counts.get(post) ?? 0) + 1);
      return likes.get(post);
    });
    const referenced = new Set(rules.flatMap(rule => rule.likesOf));
    assert.deepEqual(counts, new Map([...referenced].map(post => [post, 1])));
    assert.deepEqual(orderedMatches(actual), orderedMatches(expected));
    const reversed = rules.toReversed().map(rule => ({
      ...rule, subjects: rule.subjects.toReversed(), likesOf: rule.likesOf.toReversed(),
    }));
    assert.deepEqual(orderedMatches(await targets({ accountDid: account, rules: reversed, allow }, async post =>
      likes.get(post).toReversed())), orderedMatches(expected));
  }), 300);
});

test('rule normalization preserves account settings and is idempotent on canonical drafts', async () => {
  const names = rows.flatMap(([handle, did]) => [handle, '@' + handle.toUpperCase(), did]);
  const canonicalPosts = new Map(rows.flatMap(([handle, did]) => {
    const canonical = 'at://' + did + '/app.bsky.feed.post/a';
    return [['https://bsky.app/profile/' + handle + '/post/a?from=timeline', canonical], [canonical, canonical]];
  }));
  const inputs = fc.array(fc.constantFrom(...names), { maxLength: 12 });
  const links = fc.array(fc.constantFrom(...canonicalPosts.keys()), { maxLength: 12 });
  const rule = fc.record({ subjects: inputs, likesOf: links });
  const resolve = async input => {
    if (input.startsWith('did:')) return input;
    return rows.find(row => row[0] === input.replace(/^@/, '').toLowerCase())[1];
  };

  await check(fc.asyncProperty(fc.array(rule, { maxLength: 5 }), inputs, async (rules, allow) => {
    const draft = { rules: rules.map((rule, i) => ({ ...rule, name: ' rule-' + i + ' ' })), allow };
    const source = structuredClone(draft);
    const saved = await normalizePolicy(base, draft, resolve);
    assert.deepEqual(draft, source);
    assert.equal(saved.accountDid, base.accountDid);
    assert.equal(saved.pds, base.pds);
    assert.equal(saved.handle, base.handle);
    assert.deepEqual(saved.allow, [...new Set(await Promise.all(allow.map(resolve)))]);

    for (const [i, rule] of saved.rules.entries()) {
      assert.equal(rule.name, 'rule-' + i);
      assert.deepEqual(rule.subjects, [...new Set(await Promise.all(rules[i].subjects.map(resolve)))]);
      assert.deepEqual(rule.likesOf, [...new Set(rules[i].likesOf.map(link => canonicalPosts.get(link)))]);
    }
    const normalizedAgain = await normalizePolicy(base, policyOf(saved, 'revision'), resolve);
    assert.deepEqual(normalizedAgain, saved);
    assert.deepEqual(readConfig(saved), saved);
  }), 250);
});

test('drafts cannot change the account or PDS or use a different post service', async () => {
  const malformedPost = fc.constantFrom(
    'http://bsky.app/profile/a.example/post/a',
    'https://bsky.app.other.example/profile/a.example/post/a',
    'https://bsky.app/profile/a.example/post/%2Fa',
    'at://a.example/app.bsky.graph.block/a',
  );
  const field = fc.constantFrom('accountDid', 'pds', 'handle', 'session', 'token');
  await check(fc.asyncProperty(malformedPost, field, fc.string(), async (post, key, value) => {
    const neverResolve = () => assert.fail('invalid inputs must not trigger identity resolution');
    await assert.rejects(normalizePolicy(base, { rules: [], [key]: value }, neverResolve), /rules policy/);
    await assert.rejects(normalizePolicy(base, { rules: [{ name: 'Rule', likesOf: [post] }] }, neverResolve), /post/);
  }), 80);
});
