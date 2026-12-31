import { muteName } from './actions.mjs';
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

export function recordEvent(state, action, did, { rules = [], reason, uri, cid, provenance } = {}) {
  (state.history ??= []).push({ at: new Date().toISOString(), action, did, rules, reason, uri, cid, provenance });
}

function trackBlock(pds, state, did, entry, cid, reason) {
  const owned = { kind: 'owned', key: entry.key, cid, rules: entry.rules ?? [],
    ...(entry.provenance && { provenance: entry.provenance }) };
  recordEvent(state, 'blocked', did, { ...owned, uri: pds.uri(entry.key), reason });
  return owned;
}

function finishDelete(pds, state, did, entry) {
  const release = entry.deleteMode === 'release';
  recordEvent(state, release ? 'released' : 'pruned', did, { ...entry, uri: pds.uri(entry.key) });
  return release ? { kind: 'held', reason: 'Released by the user', rules: entry.rules ?? [] } : undefined;
}

export function reconcile(pds, state, snapshot, desired, prune, releaseDid, only = releaseDid ? [releaseDid] : undefined) {
  const plan = [];
  const subjects = only ?? [...new Set([...desired.keys(), ...Object.keys(state.entries)])].sort();

  for (const did of subjects) {
    const wanted = desired.has(did);
    const existing = snapshot.subjects.has(did);
    const rules = [...(desired.get(did) ?? [])];
    const previous = state.entries[did];
    // Only a full reconciliation or an explicit Release may finish a late
    // write. A submission or reviewed batch must always remain add-only.
    const cancelled = previous?.pendingCreate && (!only || releaseDid);
    let entry = cancelled ? previous.pendingCreate : previous;
    const record = entry?.key && snapshot.records.get(pds.uri(entry.key));
    const hold = reason => ({ kind: 'held', reason, rules: previous?.rules ?? rules });

    if (entry?.kind === 'creating') {
      if (!entry.rejected && record && record.value.subject === did && record.value.createdAt === entry.createdAt &&
          Object.keys(record.value).length === 3) {
        entry = trackBlock(pds, state, did, { ...entry, rules: entry.rules ?? rules }, record.cid,
          'Recovered after an interrupted request');
        // Keep the release decision durable even if login or shutdown stops
        // this check between reconciliation and the conditional delete.
        if (cancelled) entry = { ...entry, kind: 'deleting', deleteMode: 'release' };
      } else if (cancelled) {
        // Once the repository advances, the original swapCommit cannot succeed.
        entry = record || snapshot.commit !== entry.baseCommit ? hold(previous.reason) : previous;
      } else if (record || existing || (!entry.rejected && entry.baseCommit !== snapshot.commit)) {
        entry = hold('Unconfirmed create after the repository changed');
      }
    }

    if (entry?.kind === 'owned' || entry?.kind === 'deleting') {
      if (!record && entry.kind === 'deleting' && (entry.deleteMode === 'release' || (!wanted && !releaseDid))) {
        entry = finishDelete(pds, state, did, entry);
      } else if (!record || record.cid !== entry.cid || record.value.subject !== did) {
        entry = hold('The exact block was removed or changed outside the tool');
      }
    }

    if (entry?.kind === 'external' && !releaseDid) {
      if (!wanted && !entry.submitted) entry = undefined;
      else if (!existing) entry = hold('An existing block was removed outside the tool');
    }

    if (!entry && wanted && existing) {
      entry = { kind: 'external', rules };
      recordEvent(state, 'observed', did, entry);
    }
    if (entry?.kind === 'held' && previous?.kind !== 'held' && entry.reason !== 'Released by the user') {
      recordEvent(state, 'held', did, entry);
    }
    if (entry !== previous) {
      if (entry) state.entries[did] = entry;
      else delete state.entries[did];
    }

    if ((releaseDid || cancelled) && (entry?.kind === 'owned' || entry?.kind === 'deleting')) {
      plan.push({ action: 'delete', mode: 'release', did, rules: entry.rules ?? [] });
      continue;
    }

    switch (entry?.kind) {
      case 'held':
        plan.push({ action: 'hold', did, reason: entry.reason, rules });
        break;
      case 'external':
        plan.push({ action: 'existing', did, rules });
        break;
      case 'creating':
        // Undo is durable before its first network read. Preserve the intent
        // for late-write recovery, but never send it again while Undo is pending.
        if (state.pendingUndos?.some(job => job.runId === entry.provenance?.run)) {
          plan.push({ action: 'hold', did, reason: 'Undo pending for this run', rules });
        } else if (wanted && !existing) plan.push({ action: 'create', did, rules });
        else plan.push({ action: 'hold', did, reason: 'A prior create may still be in flight', rules });
        break;
      case 'deleting':
        if (entry.deleteMode === 'release') {
          plan.push({ action: 'hold', did, reason: 'Release is pending. Run release again to finish it.', rules });
          break;
        }
        // A pending prune uses the same ownership checks as a confirmed block.
      case 'owned':
        if (wanted) {
          plan.push({ action: 'owned', did, rules });
        } else {
          const independent = entry.provenance?.kind === 'submit' && !entry.provenance.evidence?.some(ref => ref.list);
          plan.push({ action: prune && !independent ? 'delete' : 'retain', did, rules });
        }
        break;
      default:
        if (wanted) plan.push({ action: 'create', did, rules });
    }
  }

  return plan;
}

export async function execute(pds, state, snapshot, plan, save, emit = value => console.log(JSON.stringify(value)), run, signal) {
  let commit = snapshot.commit;
  for (const row of plan) {
    const { action, did, rules, mode, evidence } = row;
    signal?.throwIfAborted();
    if (row.moderation && row.moderation !== 'block') {
      if (action === 'create' || action === 'delete') await writeMute(pds, state, row, save, emit, run, signal);
      continue;
    }
    if (action === 'create') {
      const previous = state.entries[did];
      const provenance = run && { run: run.id, kind: run.kind, revision: run.revision, evidence };
      // A retry shares its run's durable identity. A different run attempting
      // a genuinely missing block needs its own key, evidence and undo scope.
      const retry = previous && previous.provenance?.run === run?.id;
      const intent = retry ? previous : { key: newKey(), createdAt: new Date().toISOString(), rules, provenance };
      const entry = { ...intent, kind: 'creating', baseCommit: commit };
      delete entry.rejected;
      state.entries[did] = entry;
      await save(did);
      let result;
      try {
        result = await pds.create(did, entry, commit);
      } catch (error) {
        // A definitive refusal is safe to retry after an unrelated write.
        // Never erase uncertainty from a previous lost response.
        if ([401, 403, 429].includes(error.httpStatus) && (!previous || previous.rejected)) {
          entry.rejected = true;
          await save(did);
        } else if (error.xrpcCode === 'InvalidSwap' && !retry) {
          if (previous) state.entries[did] = previous;
          else delete state.entries[did];
          await save(did);
        }
        throw error;
      }
      state.entries[did] = trackBlock(pds, state, did, entry, result.cid);
      commit = result.commit;
      await save(did);
      emit({ applied: 'create', did });
    } else if (action === 'delete') {
      const previous = state.entries[did];
      const entry = { ...previous, kind: 'deleting', deleteMode: mode ?? 'prune' };
      state.entries[did] = entry;
      await save(did);
      try {
        commit = await pds.remove(entry, commit);
      } catch (error) {
        if (error.xrpcCode === 'InvalidSwap' && previous.kind === 'owned') {
          state.entries[did] = previous;
          await save(did);
        }
        throw error;
      }
      const remaining = finishDelete(pds, state, did, entry);
      if (remaining) state.entries[did] = remaining;
      else delete state.entries[did];
      await save(did);
      emit({ applied: mode === 'release' ? 'release' : 'delete', did });
    }
  }
}

export function muteEvent(state, action, did, entry) {
  recordEvent(state, action, did, entry);
  state.history.at(-1).moderation = entry.moderation;
}

export function holdMute(state, did, entry, reason) {
  const held = { kind: 'held', moderation: entry.moderation, rules: entry.rules, reason };
  state.mutes[did] = held;
  muteEvent(state, 'mute-held', did, held);
  return reason;
}

async function writeMute(pds, state, row, save, emit, run, signal) {
  const { did, before, after, rules, evidence, moderation, mode } = row;
  const old = state.mutes[did];
  const provenance = run && { run: run.id, kind: run.kind, revision: run.revision, evidence };
  const entry = row.action === 'create'
    ? { kind: 'owned', mask: after, baseline: row.baseline, moderation: muteName(after), rules, provenance,
        ...(old?.kind === 'owned' && { previous: old }) }
    : old;
  // Recheck immediately before replacement. Unlike a record, a mute has no
  // conditional write, so even this cannot detect an identical manual re-mute.
  const current = (await pds.muteStates([did])).get(did);
  if (!current || current.byList || current.mask !== before) {
    const reason = holdMute(state, did, old ?? entry, 'Mute changed during this run');
    await save(did);
    emit({ action: 'hold', did, moderation, reason });
    return;
  }
  signal?.throwIfAborted();
  state.mutes[did] = { ...entry, kind: 'pending', before, after };
  await save(did);
  try {
    await pds.setMute(did, after);
  } catch (error) {
    if ([400, 401, 403, 429].includes(error.httpStatus)) {
      if (old) state.mutes[did] = old;
      else delete state.mutes[did];
    } else {
      holdMute(state, did, entry, 'Unconfirmed mute change. Review the current setting before clearing the hold.');
    }
    await save(did);
    throw error;
  }
  if (row.action === 'create') {
    state.mutes[did] = entry;
    muteEvent(state, 'muted', did, entry);
  } else {
    if (row.previous) {
      state.mutes[did] = row.holdRemaining
        ? { ...row.previous, hold: true, reason: 'Mute from this list released. Remaining settings are kept.' }
        : row.previous;
    } else if (mode === 'release') state.mutes[did] = { kind: 'held', moderation, rules, reason: 'Mute released by the user' };
    else delete state.mutes[did];
    muteEvent(state, after ? 'mute-restored' : 'unmuted', did, { ...entry, moderation: muteName(after) ?? moderation });
  }
  await save(did);
  emit({ applied: mode === 'release' ? 'release' : row.action, did, moderation: entry.moderation });
}
