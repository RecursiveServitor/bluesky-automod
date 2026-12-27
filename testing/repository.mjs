import assert from 'node:assert/strict';
import { execute, reconcile } from '../reconcile.mjs';

const collection = 'app.bsky.graph.block';
const owner = 'did:plc:owner';
const mismatch = () => Object.assign(new Error('InvalidSwap'), { xrpcCode: 'InvalidSwap' });

export class Repository {
  records = new Map();
  changes = [];
  durable = { entries: {} };
  revision = 0;
  serial = 0;
  writes = 0;
  beforeWrite;
  fault;
  uri(key) { return 'at://' + owner + '/' + collection + '/' + key; }
  commit() { return 'head-' + this.revision; }

  snapshot() {
    return {
      commit: this.commit(),
      records: new Map([...this.records].map(([key, { cid, value }]) => [this.uri(key), { cid, value }])),
      subjects: new Set([...this.records.values()].map(({ value }) => value.subject)),
    };
  }

  foreign(did, key = 'manual-' + ++this.serial) {
    return this.put(key, did, '2026-01-01T00:00:00.000Z', 'manual');
  }

  put(key, did, date, actor) {
    this.revision++;
    const record = {
      cid: 'record-' + ++this.serial,
      value: { $type: collection, subject: did, createdAt: date },
      actor,
    };
    this.records.set(key, record);
    return record;
  }

  manualRemove(did) {
    for (const [key, record] of this.records) {
      if (record.value.subject === did) this.erase(key);
    }
  }

  automatedKey(did) {
    return [...this.records].find(([, record]) => record.actor === 'tool' && record.value.subject === did)?.[0];
  }

  erase(key) {
    assert.equal(this.records.delete(key), true);
    this.revision++;
  }

  startWrite(commit) {
    const number = this.writes++;
    const before = this.beforeWrite;
    this.beforeWrite = undefined;
    before?.();
    if (commit !== this.commit()) throw mismatch();
    if (number === this.fault?.number && this.fault.phase === 'before') throw new Error('Interrupted write');
    return number;
  }

  finishWrite(number) {
    if (number === this.fault?.number && this.fault.phase === 'after') throw new Error('Interrupted write');
  }

  async create(did, entry, commit) {
    const saved = this.durable.entries[did];
    assert.equal(saved.kind, 'creating', 'the create intent must already be durable');
    assert.equal(saved.key, entry.key);
    assert.equal(saved.baseCommit, commit);
    assert.match(entry.key, /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/);
    const number = this.startWrite(commit);
    if (this.records.has(entry.key)) throw mismatch();
    const record = this.put(entry.key, did, entry.createdAt, 'tool');
    this.changes.push({ action: 'create', did, key: entry.key, cid: record.cid });
    this.finishWrite(number);
    return { cid: record.cid, commit: this.commit() };
  }

  async remove(entry, commit) {
    const number = this.startWrite(commit);
    const record = this.records.get(entry.key);
    if (record?.cid !== entry.cid) throw mismatch();
    const saved = this.durable.entries[record.value.subject];
    assert.equal(saved.kind, 'deleting', 'the delete intent must already be durable');
    assert.equal(saved.cid, record.cid);
    assert.equal(record.actor, 'tool', 'a foreign record must never be deleted');
    this.erase(entry.key);
    this.changes.push({ action: 'delete', did: record.value.subject, key: entry.key, cid: record.cid });
    this.finishWrite(number);
    return this.commit();
  }

  preview(desired, prune = false, release) {
    return reconcile(this, structuredClone(this.durable), this.snapshot(), desired, prune, release);
  }

  async apply(desired, prune = false, release) {
    const state = structuredClone(this.durable);
    const snapshot = this.snapshot();
    const plan = reconcile(this, state, snapshot, desired, prune, release);
    const save = async () => { this.durable = structuredClone(state); };
    await save();
    await execute(this, state, snapshot, plan, save, () => {});
    return plan;
  }
}
