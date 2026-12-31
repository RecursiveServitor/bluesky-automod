import { RequestError } from '../dashboard/http.mjs';
import { didPattern, validAccount } from '../pds.mjs';
import { validListName } from '../lists.mjs';
import { idPattern } from '../review.mjs';
import { actions, selection, validAction } from '../actions.mjs';
import { pageRange } from '../history.mjs';

export function validDeviceArgs([, action, arg, label, ...rest]) {
  if (rest.length) return false;
  if (action === 'list') return arg === undefined && label === undefined;
  if (action === 'revoke') return typeof arg === 'string' && idPattern.test(arg) && label === undefined;
  return action === 'pair' && ['read', 'manage'].includes(arg) && typeof label === 'string' &&
    label.length <= 80 && !!label.trim() && !/^[-\s]|[\x00-\x1f\x7f]/.test(label);
}

export function deviceCommand(store, did, args) {
  if (!validDeviceArgs(args)) throw new RequestError(400, 'Choose access and a device name of 1–80 characters.');
  const [, action, arg, label] = args;
  if (action === 'pair') return store.pairExtension(did, label.trim(), arg);
  if (action === 'list') return store.extensions(did);
  return { revoked: store.revokeExtension(did, arg) };
}

const invalid = () => { throw new RequestError(400, 'Invalid extension request.'); };

// Intentionally separate from the operator and dashboard command routers. Device
// credentials can never grant access to OAuth, other devices, or arbitrary CLI args.
export async function extensionRequest({ store, operate, findAccount, token, body }) {
  const device = store.extension(token);
  if (!device) throw new RequestError(401, 'Pair this browser with the dashboard again.');
  const { did, scope, id } = device;
  const { action, actor, key, moderation } = body;
  if (!validAction(moderation) || (moderation !== undefined && !['preview', 'queue', 'watch', 'add'].includes(action))) invalid();
  const resolveSubject = async () => {
    if (typeof actor !== 'string' || !validAccount(actor)) invalid();
    try {
      const subject = await findAccount(actor);
      if (didPattern.test(subject)) return subject;
    } catch { /* Do not forward lookup service details. */ }
    throw new RequestError(422, 'Could not resolve this Bluesky account. Check the handle and try again.');
  };
  const run = async (args, draft) => {
    if (!store.extension(token)) throw new RequestError(401, 'Device access revoked.');
    return operate(did, args, draft, { submissionRule: 'Browser extension' });
  };
  if (action === 'disconnect') return { revoked: store.revokeExtension(did, id) };
  if (action === 'status') {
    const [page] = await run(['history', 'page']);
    const [connection] = await run(['connection']);
    return { did, scope, authorized: connection.authorized, ...(connection.muteAuthorized && { muteAuthorized: true }), paused: page.paused,
      pending: page.interruptedBatches.length, lastRun: page.lastRun };
  }
  if (action === 'profile' || action === 'list') {
    const subject = await resolveSubject();
    if (action === 'list') {
      if (!validKey(key)) invalid();
      const uri = 'at://' + subject + '/app.bsky.graph.list/' + key;
      const [sources] = await run(['imports']);
      const saved = sources.find(item => item.uri === uri);
      if (!saved) return { subject };
      const [[report]] = await run(['imports', 'verify', saved.list]);
      return { subject, list: saved.list, mode: saved.mode, verified: report.verified,
        blocked: report.blocked, ...(report.action && { action: report.action, muted: report.muted }), missing: report.missing.length, held: report.held.length,
        excluded: report.excluded.length, error: report.error };
    }
    const [history] = await run(['history', 'page', 'account=' + subject]);
    const [rules] = await run(['rules', 'show']);
    return { subject, entry: history.entries[0], events: history.events.slice(0, 5),
      ...(rules.lists?.some(list => list.action) && { defaults: Object.fromEntries(rules.lists.map(list => [list.name, list.action ?? 'block'])) }),
      allowed: rules.allow.includes(subject), lists: (rules.lists ?? []).map(list => list.name) };
  }
  if (scope !== 'manage') throw new RequestError(403, 'This browser has read-only access.');
  if (action === 'pause' || action === 'unpause') return (await run([action]))[0];
  if (['add', 'allow', 'watch'].includes(action)) {
    if (typeof actor !== 'string' || !didPattern.test(actor) || actor.length > 2048) invalid();
    const [policy] = await run(['rules', 'show']);
    if (action === 'watch') {
      if (!validKey(key) || !validListName(body.name)) invalid();
      const { list } = body;
      if (list !== undefined && (!validListName(list) || !policy.lists?.some(item => item.name === list))) {
        throw new RequestError(409, 'Choose a saved private list.');
      }
      const post = 'at://' + actor + '/app.bsky.feed.post/' + key;
      const fallback = policy.lists?.find(item => item.name === list)?.action ?? 'block';
      if (body.inherit !== undefined && typeof body.inherit !== 'boolean') invalid();
      if (body.inherit && moderation !== fallback) throw new RequestError(409, 'List action changed. Preview this post again.');
      const rule = { name: body.name, ...selection(body.inherit ? undefined : moderation), ...(list && { list }) };
      if (body.snapshotId !== undefined) {
        if (typeof body.snapshotId !== 'string' || !idPattern.test(body.snapshotId) || !store.ownsPreview(id, body.snapshotId)) invalid();
        const saved = store.accounts.preview(did, body.snapshotId);
        if (!saved?.frozen || saved.runId || saved.editRevision !== policy.revision ||
            saved.frozen.post !== post || saved.frozen.action !== (moderation ?? fallback)) {
          throw new RequestError(409, 'Preview this post again.');
        }
        rule.subjects = saved.frozen.subjects;
      } else {
        if (policy.rules.some(item => item.likesOf?.includes(post) && item.list === list &&
            (item.action ?? fallback) === (moderation ?? fallback))) return { changed: false };
        rule.likesOf = [post];
      }
      policy.rules.push(rule);
    } else {
      const members = action === 'allow' ? policy.allow :
        policy.lists?.find(list => list.name === body.list)?.subjects;
      if (!members) throw new RequestError(409, 'Choose a saved private list.');
      if (action === 'add' && (policy.lists.find(list => list.name === body.list)?.action ?? 'block') !== (moderation ?? 'block')) {
        throw new RequestError(409, 'List action changed. Reopen this profile.');
      }
      if (members.includes(actor)) return { changed: false };
      members.push(actor);
    }
    // Use the dashboard's revision check and pending batch policy.
    await run(['rules', 'activate', '-'], policy);
    return { changed: true };
  }
  if (action === 'preview') {
    if (!validKey(key)) invalid();
    const subject = await resolveSubject();
    const post = 'at://' + subject + '/app.bsky.feed.post/' + key;
    const [policy] = await run(['rules', 'show']);
    const [report] = await run(['rules', 'preview', '-', 'rule=Likes on ' + key], { revision: policy.revision,
      allow: policy.allow, lists: [], rules: [{ name: 'Likes on ' + key, likesOf: [post], ...selection(moderation) }] });
    const matches = report.plan.filter(row => row.evidence?.some(item => item.post === post));
    const creates = matches.filter(row => row.action === 'create');
    const preview = report.snapshotId ?? report.previewId;
    if (preview) store.extensionPreview(id, preview);
    return { subject, ...(moderation && { moderation }), previewId: report.previewId, total: matches.length, creates: creates.length,
      lists: (policy.lists ?? []).map(list => list.name), snapshotId: report.snapshotId,
      defaults: Object.fromEntries((policy.lists ?? []).map(list => [list.name, list.action ?? 'block'])),
      disabled: (policy.lists ?? []).filter(list => !list.enabled).map(list => list.name), ...candidatePage(creates, 1) };
  }
  if (action === 'candidates' || action === 'queue') {
    if (typeof body.id !== 'string' || !idPattern.test(body.id)) invalid();
    if (!store.ownsPreview(id, body.id)) throw new RequestError(400, 'Preview unavailable. Preview this post again.');
    const preview = store.accounts.preview(did, body.id);
    if (!preview || preview.runId) throw new RequestError(409, 'Preview this post again.');
    if (action === 'candidates') {
      if (!Number.isSafeInteger(body.page) || body.page < 1) invalid();
      return candidatePage(preview.plan, body.page);
    }
    if (preview.plan.some(row => (row.moderation ?? 'block') !== (moderation ?? 'block'))) invalid();
    const [result] = await run(['rules', 'queue', body.id]);
    store.consumePreview(did, body.id);
    return result;
  }
  if (![...actions, 'release', 'keep', 'resume', 'release-mute', 'keep-mute', 'resume-mute'].includes(action) ||
      typeof actor !== 'string' || !didPattern.test(actor) || actor.length > 2048 || actor === did) invalid();
  if (actions.includes(action)) return (await run(['submit', '-'], { dids: [actor], action }))[0];
  return { results: await run([action, actor]) };
}

function validKey(key) {
  return typeof key === 'string' && /^[a-zA-Z0-9._~:-]+$/.test(key) && key !== '.' && key !== '..';
}

function candidatePage(rows, page) {
  const range = pageRange(rows.length, page);
  return { range, candidates: rows.slice(range.start, range.end).map(row => row.did) };
}
