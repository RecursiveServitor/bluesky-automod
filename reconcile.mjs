import { randomInt } from 'node:crypto';

const alphabet = '234567abcdefghijklmnopqrstuvwxyz';
const clockId = BigInt(randomInt(1024));
let lastMicrosecond = 0n;

function newKey() {
  const now = BigInt(Date.now()) * 1000n;
  lastMicrosecond = now > lastMicrosecond ? now : lastMicrosecond + 1n;
  let value = (lastMicrosecond << 10n) | clockId;
  let result = '';
  for (let digit = 0; digit < 13; digit++) {
    result = alphabet[Number(value & 31n)] + result;
    value >>= 5n;
  }
  return result;
}

export function reconcile(pds, state, snapshot, desired, prune) {
  const plan = [];
  const subjects = [...new Set([...desired.keys(), ...Object.keys(state.entries)])].sort();

  for (const did of subjects) {
    const wanted = desired.has(did);
    const existing = snapshot.subjects.has(did);
    const rules = [...(desired.get(did) ?? [])];
    let entry = state.entries[did];
    const record = entry?.key && snapshot.records.get(pds.uri(entry.key));

    if (entry?.kind === 'creating') {
      if (record && record.value.subject === did && record.value.createdAt === entry.createdAt &&
          Object.keys(record.value).length === 3) {
        entry = { kind: 'owned', key: entry.key, cid: record.cid };
      } else if (record || entry.baseCommit !== snapshot.commit) {
        entry = { kind: 'held', reason: 'Unconfirmed create after the repository changed' };
      }
    }

    if (entry?.kind === 'owned' || entry?.kind === 'deleting') {
      if (!record && entry.kind === 'deleting' && !wanted) {
        entry = undefined;
      } else if (record?.cid !== entry.cid || record.value.subject !== did) {
        entry = { kind: 'held', reason: 'The exact block was removed or changed outside the tool' };
      }
    }

    if (entry?.kind === 'external') {
      if (!wanted) entry = undefined;
      else if (!existing) entry = { kind: 'held', reason: 'An existing block was removed outside the tool' };
    }

    if (!entry && wanted && existing) entry = { kind: 'external' };
    if (entry) state.entries[did] = entry;
    else delete state.entries[did];

    switch (entry?.kind) {
      case 'held':
        plan.push({ action: 'hold', did, reason: entry.reason, rules });
        break;
      case 'external':
        plan.push({ action: 'existing', did, rules });
        break;
      case 'creating':
        if (wanted && !existing) plan.push({ action: 'create', did, rules });
        else plan.push({ action: 'hold', did, reason: 'A prior create may still be in flight', rules });
        break;
      case 'owned':
      case 'deleting':
        if (wanted) {
          plan.push({ action: 'owned', did, rules });
        } else {
          plan.push({ action: prune ? 'delete' : 'retain', did, rules });
        }
        break;
      default:
        if (wanted) plan.push({ action: 'create', did, rules });
    }
  }

  return plan;
}

export async function execute(pds, state, snapshot, plan, save) {
  let commit = snapshot.commit;
  for (const { action, did } of plan) {
    if (action === 'create') {
      const previous = state.entries[did];
      const intent = previous ?? { key: newKey(), createdAt: new Date().toISOString() };
      const entry = { ...intent, kind: 'creating', baseCommit: commit };
      state.entries[did] = entry;
      await save();
      let result;
      try {
        result = await pds.create(did, entry, commit);
      } catch (error) {
        if (error.xrpcCode === 'InvalidSwap' && !previous) {
          delete state.entries[did];
          await save();
        }
        throw error;
      }
      state.entries[did] = { kind: 'owned', key: entry.key, cid: result.cid };
      commit = result.commit;
      await save();
      console.log(JSON.stringify({ applied: 'create', did }));
    } else if (action === 'delete') {
      const previous = state.entries[did];
      const entry = { ...previous, kind: 'deleting' };
      state.entries[did] = entry;
      await save();
      try {
        commit = await pds.remove(entry, commit);
      } catch (error) {
        if (error.xrpcCode === 'InvalidSwap' && previous.kind === 'owned') {
          state.entries[did] = previous;
          await save();
        }
        throw error;
      }
      delete state.entries[did];
      await save();
      console.log(JSON.stringify({ applied: 'delete', did }));
    }
  }
}
