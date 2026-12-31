import { decision, masks, muteName } from './actions.mjs';
import { reconcile, muteEvent, holdMute } from './reconcile.mjs';

function* muteHistory(entry) {
  for (let cursor = entry; cursor; cursor = cursor.previous) yield cursor;
}

export function muteOwnedByList(entry, name) {
  return [...muteHistory(entry)].some(cursor => cursor.provenance?.evidence?.some(ref => ref.list === name));
}

// Recover the contribution of each retained source rather than its effective
// mask, which may include bits inherited from the source we are removing.
function retainedMute(entry, select) {
  if (entry?.kind !== 'owned') return;
  let previous;
  let mask = entry.baseline;
  for (const cursor of [...muteHistory(entry)].reverse()) {
    const evidence = cursor.provenance?.evidence ?? [];
    const refs = select(cursor, evidence);
    if (!refs) continue;
    const requested = refs.length ? masks[decision(refs)] : cursor.mask;
    const after = mask | (requested & cursor.mask & entry.mask);
    if (after === mask) continue;
    previous = { ...cursor, mask: after, moderation: muteName(after), previous };
    if (cursor.provenance) previous.provenance = { ...cursor.provenance, evidence: refs };
    if (refs.length) previous.rules = [...new Set(refs.map(ref => ref.rule))];
    mask = after;
  }
  return previous;
}

// The appview replaces the entire scope. Preserve the observed manual
// baseline and never infer ownership from a successful read alone.
export async function planMutes(pds, state, snapshot, wanted, { prune, release, undo, releaseList } = {}) {
  const ledger = state.mutes ??= {};
  const ids = new Set(wanted.keys());
  if (prune) for (const did of Object.keys(ledger)) ids.add(did);
  if (!ids.size) return [];
  const read = [...ids].filter(did => ledger[did]?.kind !== 'held' &&
    (release || (!ledger[did]?.hold && (!snapshot.subjects.has(did) || !wanted.has(did)))));
  const current = read.length ? await pds.muteStates(read) : new Map();
  const result = [];
  for (const did of ids) {
    const entry = ledger[did];
    const request = wanted.get(did);
    const moderation = request?.moderation ?? entry?.moderation;
    const row = { did, moderation, rules: request?.rules ?? entry?.rules ?? [], evidence: request?.evidence };
    const add = (action, extras) => result.push({ ...row, action, ...extras });
    const skip = reason => add('hold', { reason });
    if (entry?.kind === 'held' || (!release && entry?.hold)) { skip(entry.reason); continue; }
    if (!release && request && snapshot.subjects.has(did)) {
      add('existing', { reason: 'Already blocked' });
      continue;
    }
    const now = current.get(did);
    if (!now) {
      add('hold', { reason: 'Private mute settings unavailable for this account', muteUnavailable: true });
      continue;
    }
    if (now.byList) { add('hold', { reason: 'Muted by a Bluesky list. Direct settings are hidden.', hiddenMute: true }); continue; }
    if (entry?.kind === 'pending') {
      skip(holdMute(state, did, entry, 'Unconfirmed mute change. Review the current setting before clearing the hold.'));
      continue;
    }
    if (entry && now.mask !== entry.mask) {
      skip(holdMute(state, did, entry, 'Mute changed outside automod'));
      continue;
    }
    const independent = prune ? retainedMute(entry, (cursor, refs) =>
      cursor.provenance?.kind === 'submit' && !refs.some(ref => ref.list) ? refs : undefined) : undefined;
    if (release || !request) {
      if (entry?.kind !== 'owned') {
        if (entry) add('retain');
        continue;
      }
      let previous = releaseList ? retainedMute(entry, (_, refs) => {
        const kept = refs.filter(ref => ref.list !== releaseList);
        return kept.length || !refs.length ? kept : undefined;
      }) : undo ? entry.previous : independent;
      // A newly matching list may have needed no write and therefore have
      // no recorded contribution. Never take away a scope it still needs.
      if (releaseList && request.otherMutes?.length) {
        const protectedMask = masks[decision(request.otherMutes)] & now.mask;
        const kept = previous?.mask ?? entry.baseline;
        if ((protectedMask & kept) !== protectedMask) {
          const mask = kept | protectedMask;
          previous = { ...entry, mask, moderation: muteName(mask), previous,
            rules: [...new Set(request.otherMutes.map(ref => ref.rule))],
            provenance: { ...entry.provenance, evidence: request.otherMutes } };
        }
      }
      const after = previous?.mask ?? entry.baseline;
      if (after !== now.mask) {
        add('delete', { before: now.mask, after, previous, holdRemaining: !!releaseList,
          mode: release ? 'release' : 'prune' });
      } else {
        add('retain');
      }
      continue;
    }
    const required = masks[moderation];
    if (!required) throw new Error('Invalid mute scope.');
    const baseline = entry?.baseline ?? now.mask;
    const minimum = independent?.mask ?? baseline;
    const after = (prune ? minimum : now.mask) | required;
    if (now.mask === after) {
      if (!entry) {
        ledger[did] = { kind: 'external', mask: now.mask, moderation: muteName(now.mask), rules: row.rules };
        muteEvent(state, 'mute-observed', did, ledger[did]);
      }
      add(entry?.kind === 'owned' ? 'owned' : 'existing', { effective: muteName(now.mask) });
    } else if (prune && after === minimum) {
      add('delete', { before: now.mask, after, previous: independent, mode: 'prune' });
    } else {
      add('create', { before: now.mask, after, baseline, effective: muteName(after),
        ...((now.mask & after) !== now.mask && { narrowing: true }) });
    }
  }
  return result;
}

export async function planActions(pds, state, snapshot, desired, evidence, { prune = false, only = false } = {}) {
  const blocks = new Map(), mutes = new Map();
  for (const [did, rules] of desired) {
    const refs = evidence.get(did) ?? [];
    const moderation = decision(refs);
    if (moderation === 'block') blocks.set(did, rules);
    else mutes.set(did, { moderation, rules: [...rules], evidence: refs });
  }
  // A block-only grant can still service ordinary rules. A one-time job,
  // import or submission must keep its approval until it can be checked.
  const missingGrant = !only && mutes.size && pds.canMute && !await pds.canMute();
  const muted = missingGrant
    ? [...mutes].map(([did, row]) => ({ did, ...row, action: 'hold', needsMuteGrant: true,
        reason: 'Enable muting in Settings to use mute actions.' }))
    : await planMutes(pds, state, snapshot, mutes, { prune });
  const plan = reconcile(pds, state, snapshot, blocks, prune, undefined, only ? [...blocks.keys()] : undefined)
    .filter(row => !mutes.has(row.did) || row.mode === 'release')
    .map(row => ({ ...row, evidence: evidence.get(row.did) }));
  return [...plan, ...muted];
}
