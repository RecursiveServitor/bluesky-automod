import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { check } from './property.mjs';
import { Repository } from './repository.mjs';
import { execute } from '../reconcile.mjs';
import { capture, reviewedPlan, undoPlan } from '../review.mjs';
import { readSubmission, submissionReceipt, submittedPlan } from '../submission.mjs';

const dids = ['amy', 'bea', 'cam', 'dev', 'eli'].map(name => 'did:plc:' + name);
const subject = fc.constantFrom(...dids);
const setOfDids = fc.uniqueArray(subject, { maxLength: dids.length });
const nonemptyDids = fc.uniqueArray(subject, { minLength: 1, maxLength: dids.length });
const changesFor = (dids, action) => dids.map(did => [action, did]);
const writes = plan => plan.filter(row => row.action === 'create' || row.action === 'delete').map(row => [row.action, row.did]);
const mutations = repo => repo.changes.map(row => [row.action, row.did]);
const asDesired = dids => new Map(dids.map(did => [did, new Set(['Personal rule'])]));

test('daemon submissions apply only submitted DIDs, honoring exclusions and existing blocks', async () => {
  await check(fc.asyncProperty(nonemptyDids, setOfDids, setOfDids, async (submitted, allow, manual) => {
    const repo = new Repository();
    for (const did of manual) repo.foreign(did);
    const active = { accountDid: dids[0], allow };
    const payload = { dids: [...submitted, ...submitted.toReversed()], requestId: 'batch' };
    const request = readSubmission(payload);
    assert.deepEqual(readSubmission({ ...payload, dids: submitted.toReversed() }), request);
    const state = structuredClone(repo.durable);
    const snapshot = repo.snapshot();
    const save = async () => { repo.durable = structuredClone(state); };
    const run = { id: 'daemon-run', kind: 'submit', revision: 'active' };
    const plan = await submittedPlan(active, request.dids, repo, state, snapshot);
    await execute(repo, state, snapshot, plan, save, () => {}, run);

    const excluded = submitted.filter(did => did === active.accountDid || allow.includes(did));
    const eligible = submitted.filter(did => !excluded.includes(did));
    const created = eligible.filter(did => !manual.includes(did));
    assert.deepEqual(new Set(repo.changes.map(row => row.did)), new Set(created));
    assert.deepEqual(submissionReceipt(run, request.dids, plan, state), {
      runId: run.id, received: submitted.length, created: created.length,
      alreadyBlocked: eligible.length - created.length, held: 0, excluded: excluded.length,
    });
  }), 160);
});

test('approval only writes reviewed candidates and undo only removes surviving records from that run', async () => {
  await check(fc.asyncProperty(nonemptyDids, setOfDids, setOfDids, async (reviewed, newlyManual, replaced) => {
    const repo = new Repository();
    const preview = repo.preview(asDesired(reviewed));
    const approval = capture(preview, 'reviewed-revision');
    for (const did of newlyManual) repo.foreign(did);
    const state = structuredClone(repo.durable);
    const snapshot = repo.snapshot();
    const save = async () => { repo.durable = structuredClone(state); };
    const run = { id: approval.id, revision: approval.revision, kind: 'once' };
    const plan = await reviewedPlan(approval, repo, state, snapshot);
    await execute(repo, state, snapshot, plan, save, () => {}, run);

    const created = new Set(reviewed.filter(did => !newlyManual.includes(did)));
    assert.deepEqual(new Set(repo.changes.map(row => row.did)), created);
    if (!created.size) return;
    for (const did of replaced.filter(did => created.has(did))) {
      const key = repo.automatedKey(did);
      repo.manualRemove(did);
      repo.foreign(did, key);
    }

    const current = repo.snapshot();
    const undo = undoPlan(run.id, repo, state, current);
    await execute(repo, state, current, undo, save, () => {});
    assert.deepEqual(new Set(repo.changes.filter(row => row.action === 'delete').map(row => row.did)),
      new Set([...created].filter(did => !replaced.includes(did))));
    assert.deepEqual(new Set([...repo.records.values()].map(row => row.value.subject)),
      new Set([...newlyManual, ...replaced.filter(did => created.has(did))]));
  }), 160);
});

const commands = fc.array(fc.oneof(
  fc.record({ kind: fc.constant('rules'), members: setOfDids }),
  fc.record({ kind: fc.constantFrom('external-block', 'unblock', 'replace'), did: subject }),
  fc.record({ kind: fc.constant('preview'), prune: fc.boolean() }),
  fc.record({ kind: fc.constant('apply'), prune: fc.boolean() }),
  fc.record({ kind: fc.constant('release'), did: subject }),
), { minLength: 10, maxLength: 65 });

function expectations(model, members, prune, release) {
  const updates = [];
  for (const did of release ? [release] : dids) {
    const row = model.get(did);
    const wanted = members.includes(did);
    if (row.claim === 'owned' && !row.ours) row.claim = 'held';
    if (release) {
      if (row.claim === 'owned') {
        row.ours = false;
        row.claim = 'held';
        updates.push(['delete', did]);
      }
      continue;
    }
    if (row.claim === 'external') {
      if (!wanted) row.claim = undefined;
      else if (!row.foreign) row.claim = 'held';
    }
    if (row.claim === 'owned' && !wanted && prune) {
      row.ours = false;
      row.claim = undefined;
      updates.push(['delete', did]);
    }
    if (!row.claim && wanted) {
      if (row.foreign) {
        row.claim = 'external';
      } else {
        row.claim = 'owned';
        row.ours = true;
        updates.push(['create', did]);
      }
    }
  }
  return updates;
}

function checkState(model, repo) {
  for (const [did, expected] of model) {
    const actual = [...repo.records.values()].filter(row => row.value.subject === did);
    const ledger = repo.durable.entries[did];
    assert.equal(ledger?.kind, expected.claim, did);
    assert.equal(actual.filter(row => row.actor === 'manual').length, expected.foreign, did);
    assert.equal(actual.filter(row => row.actor === 'tool').length, Number(expected.ours), did);
    if (ledger?.kind === 'owned' && expected.ours) {
      assert.equal(repo.records.get(ledger.key)?.cid, ledger.cid);
    }
  }
}

test('stateful block histories agree with an independent ownership model', async () => {
  await check(fc.asyncProperty(commands, async actions => {
    const repo = new Repository();
    const model = new Map(dids.map(did => [did, { ours: false, foreign: 0 }]));
    let members = [];
    for (const operation of actions) {
      const row = model.get(operation.did);
      const desired = asDesired(members);
      switch (operation.kind) {
        case 'rules':
          members = operation.members;
          break;
        case 'external-block':
          repo.foreign(operation.did);
          row.foreign++;
          break;
        case 'unblock':
          repo.manualRemove(operation.did);
          row.foreign = 0;
          row.ours = false;
          break;
        case 'replace':
          if (row.ours) {
            repo.foreign(operation.did, repo.automatedKey(operation.did));
            row.ours = false;
            row.foreign++;
          }
          break;
        case 'preview': {
          const state = structuredClone(repo.durable);
          const current = repo.snapshot();
          const expected = expectations(structuredClone(model), members, operation.prune);
          assert.deepEqual(writes(repo.preview(desired, operation.prune)), expected);
          assert.deepEqual(repo.durable, state);
          assert.deepEqual(repo.snapshot(), current);
          break;
        }
        case 'apply':
        case 'release': {
          const release = operation.kind === 'release' ? operation.did : undefined;
          const original = repo.changes.length;
          const expected = expectations(model, members, operation.prune, release);
          const plan = await repo.apply(release ? new Map() : desired, operation.prune, release);
          assert.deepEqual(writes(plan), expected);
          assert.deepEqual(mutations(repo).slice(original), expected);
          break;
        }
      }
      checkState(model, repo);
    }
  }), 300);
});

for (const action of ['create', 'delete']) {
  test('an interrupted ' + action + ' batch converges after restart with one mutation per target', async () => {
    await check(fc.asyncProperty(nonemptyDids, fc.nat(300), fc.constantFrom('before', 'after'), async (members, cut, phase) => {
      const repo = new Repository();
      const ordered = [...members].sort();
      if (action === 'delete') await repo.apply(asDesired(members));
      const foreign = repo.foreign('did:plc:unrelated');
      const revision = repo.commit();
      const initial = repo.changes.length;
      const desired = asDesired(action === 'create' ? members : []);
      repo.fault = { number: repo.writes + cut % members.length, phase };
      await assert.rejects(repo.apply(desired, true), /Interrupted write/);
      const journal = structuredClone(repo.durable);
      assert.equal(Object.values(journal.entries).filter(row => row.kind ===
        (action === 'create' ? 'creating' : 'deleting')).length, 1);
      const snapshotAfterFault = repo.commit();
      assert.equal(snapshotAfterFault === revision, cut % members.length === 0 && phase === 'before');

      repo.fault = undefined;
      await repo.apply(desired, true);
      const checkpoint = structuredClone(repo.durable);
      await repo.apply(desired, true);
      assert.deepEqual(repo.durable, checkpoint);
      assert.deepEqual(mutations(repo).slice(initial), changesFor(ordered, action));
      assert.deepEqual([...repo.records.values()].filter(row => row.actor === 'manual'), [foreign]);
      const event = action === 'create' ? 'blocked' : 'pruned';
      assert.deepEqual(repo.durable.history.filter(row => row.action === event).map(row => row.did), ordered);
    }), 150);
  });
}

test('compare-and-swap rejects both concurrent manual blocks and record replacements', async () => {
  await check(fc.asyncProperty(subject, fc.boolean(), async (did, replacing) => {
    const repo = new Repository();
    const desired = asDesired([did]);
    if (replacing) await repo.apply(desired);
    const oldWrites = repo.changes.length;
    const key = replacing ? repo.automatedKey(did) : undefined;
    repo.beforeWrite = () => repo.foreign(did, key);
    const currentRules = replacing ? new Map() : desired;
    await assert.rejects(repo.apply(currentRules, true), /InvalidSwap/);
    const record = [...repo.records.values()].find(record => record.value.subject === did);
    assert.equal(record.actor, 'manual');
    await repo.apply(currentRules, true);
    assert.equal(repo.changes.length, oldWrites);
    assert.deepEqual([...repo.records.values()], [record]);
    assert.equal(repo.durable.entries[did].kind, replacing ? 'held' : 'external');
  }), 150);
});

test('unknown creates hold when a later commit prevents safe recovery', async () => {
  await check(fc.asyncProperty(subject, fc.constantFrom('before', 'after'), fc.boolean(), async (did, phase, removal) => {
    const repo = new Repository();
    const desired = asDesired([did]);
    repo.fault = { number: 0, phase };
    await assert.rejects(repo.apply(desired), /Interrupted write/);
    repo.fault = undefined;
    if (removal) repo.manualRemove(did);
    repo.foreign('did:plc:unrelated');
    const original = repo.changes.length;
    await repo.apply(desired);
    const recovered = phase === 'after' && !removal;
    assert.equal(repo.durable.entries[did].kind, recovered ? 'owned' : 'held');
    assert.equal(repo.snapshot().subjects.has(did), recovered);
    assert.equal(repo.changes.length, original);
    assert.equal(repo.durable.history.filter(row => row.action === 'blocked').length, recovered ? 1 : 0);
  }), 120);
});

test('scheduled runs cannot reapply a block during or after an interrupted release', async () => {
  await check(fc.asyncProperty(subject, fc.constantFrom('before', 'after'), async (did, phase) => {
    const repo = new Repository();
    const desired = asDesired([did]);
    await repo.apply(desired);
    repo.fault = { number: repo.writes, phase };
    await assert.rejects(repo.apply(new Map(), false, did), /Interrupted write/);
    repo.fault = undefined;
    const before = repo.writes;
    await repo.apply(desired);
    assert.equal(repo.writes, before, 'a scheduled check must not retry a release or create a block');
    assert.equal(repo.snapshot().subjects.has(did), phase === 'before');
    await repo.apply(new Map(), false, did);
    await repo.apply(desired);
    assert.equal(repo.snapshot().subjects.has(did), false);
    assert.equal(repo.durable.entries[did].kind, 'held');
    assert.deepEqual(mutations(repo), [['create', did], ['delete', did]]);
    assert.equal(repo.durable.history.filter(row => row.action === 'released').length, 1);
  }), 110);
});
