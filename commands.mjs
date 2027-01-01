import { RunScan } from './scan.mjs';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { didPattern, matches, Pds, profiles, readConfig, resolveAccount } from './pds.mjs';
import { pageRange, validHistoryArgs } from './history.mjs';
import { normalizePolicy, policyOf, revisionOf } from './policy.mjs';
import { planMutes } from './moderation.mjs';
import { execute, recordEvent, muteEvent } from './reconcile.mjs';
import {
  capture, editorRevision, idPattern, inspect, inspectList, membershipPage, narrowApprovedPlan, policyRevision, releasePlan,
  remainingCandidates, retainApprovals, reviewedPlan, singleRuleDraft, undoPlan, validRuleArgs, withdrawApprovalEvidence,
} from './review.mjs';
import { readSubmission, SubmissionError, submissionReceipt, submittedPlan } from './submission.mjs';
import { accountStore, openDatabase } from './state.mjs';
import { migrateAccount } from './migration.mjs';
import { due, scheduleRetry } from './batches.mjs';
import { renamePolicyList, validListArgs, validListName } from './lists.mjs';
import { masks } from './actions.mjs';
import { currentImportPlan, importedMemberships, runImports, syncMirrors, validImportArgs } from './imports.mjs';

const usage = `Usage:
  ./automod [--config FILE] release-mute|keep-mute|resume-mute DID
  ./automod [--config FILE] plan [--prune]
  ./automod [--config FILE] prune preview
  ./automod [--config FILE] prune apply REVISION [--progress]
  ./automod [--config FILE] apply [--prune] [--progress]
  ./automod [--config FILE] tick|recover [--progress]
  ./automod [--config FILE] pause|unpause
  ./automod [--config FILE] history [DID]
  ./automod [--config FILE] history page [account=HANDLE_OR_DID] [tracked=N] [changes=N] [through=N] [group=runs|run=RUN_ID] [batch=PREVIEW_ID] [candidates=N]
  ./automod [--config FILE] keep|release|resume DID
  ./automod [--config FILE] undo RUN_ID
  ./automod [--config FILE] submit FILE [LIST] [--progress]
  ./automod [--config FILE] lists
  ./automod [--config FILE] lists inspect LIST [PAGE [snapshot=ID]]
  ./automod [--config FILE] lists rename LIST NEW_NAME [REVISION]
  ./automod [--config FILE] lists why DID
  ./automod [--config FILE] lists release LIST [REVISION]
  ./automod [--config FILE] lists remove LIST DID [MEMBERSHIP_REVISION]
  ./automod [--config FILE] imports [discover]
  ./automod [--config FILE] imports preview [block|mute|mute-reposts|mute-quotes] all|URL...
  ./automod [--config FILE] imports inspect PREVIEW_ID [all|create|blocked|held|excluded|overlap|HANDLE_OR_DID] [PAGE]
  ./automod [--config FILE] imports snapshot|mirror [disabled] PREVIEW_ID [except DID ...]
  ./automod [--config FILE] imports snapshot|mirror [disabled] [block|mute|mute-reposts|mute-quotes] all|URL...
  ./automod [--config FILE] imports exceptions LIST [PAGE]
  ./automod [--config FILE] imports skip LIST DID [MEMBERSHIP_REVISION]
  ./automod [--config FILE] imports restore LIST DID
  ./automod [--config FILE] imports sync|verify [LIST]
  ./automod [--config FILE] imports coverage PAGE [LIST [snapshot=ID]]
  ./automod [--config FILE] imports disconnect LIST
  ./automod [--config FILE] imports remove LIST DID [MEMBERSHIP_REVISION]
  ./automod [--config FILE] profiles DID [DID ...]
  ./automod [--config FILE] rules show|active|status
  ./automod [--config FILE] rules preview FILE [rule=NAME]
  ./automod [--config FILE] rules snapshot FILE rule=NAME
  ./automod [--config FILE] rules activate FILE
  ./automod [--config FILE] rules once PREVIEW_ID [--progress]
  ./automod [--config FILE] rules queue|discard PREVIEW_ID
  ./automod serve [--config FILE] [--port PORT]
  ./automod host --origin HTTPS_ORIGIN [--port PORT] [--interval-seconds SECONDS]
  ./automod remote invite|uninvite DID
  ./automod remote DID progress
  ./automod remote DID apply --background
  ./automod remote DID stop RUN_ID
  ./automod remote DID extension list
  ./automod remote DID extension pair read|manage LABEL
  ./automod remote DID extension revoke DEVICE_ID
  ./automod remote DID COMMAND
`;

export async function runCommand(args, {
  stateDir = process.env.BSKY_AUTOMOD_STATE_DIR,
  makePds = config => new Pds(config),
  emit = value => console.log(JSON.stringify(value)),
  inputText,
  expectedAccount,
  accounts,
  signal,
  activity,
  submissionRule, allowedActions,
  recoverOnTick = true,
} = {}) {
  const { values, positionals } = parseArgs({
    args,
    options: { config: { type: 'string', default: 'rules.json' }, prune: { type: 'boolean' }, progress: { type: 'boolean' }, help: { type: 'boolean' } },
    allowPositionals: true,
  });
  if (values.help || !positionals.length) {
    console.log(usage.trim());
    return;
  }
  if (!validInvocation(positionals, values.prune)) {
    throw new Error(usage.trim());
  }

  if (values.progress) {
    if (accounts || !(positionals[0] === 'rules' && positionals[1] === 'once' ||
        ['apply', 'tick', 'recover', 'submit'].includes(positionals[0]) ||
        positionals[0] === 'prune' && positionals[1] === 'apply')) throw new Error(usage.trim());
    activity = terminalProgress();
  }

  const configPath = accounts ? undefined : await realpath(values.config);
  const original = accounts ? accounts.config(expectedAccount) : await readFile(configPath, 'utf8');
  if (original === undefined) throw new Error('Sign in before running commands for this account.');
  const config = readConfig(JSON.parse(original));
  if (expectedAccount && config.accountDid !== expectedAccount) {
    throw new Error('The rules file has an unexpected account.');
  }
  let db;
  try {
    if (!accounts) {
      if (!stateDir) throw new Error('Use the ./automod launcher.');
      const info = await lstat(stateDir);
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
        throw new Error('The state directory must be owned by you and accessible only to you.');
      }
      db = openDatabase(join(stateDir, 'state.sqlite3'));
      accounts = accountStore(db);
      await migrateAccount(accounts, stateDir, config);
    }
    const context = { values, positionals, config, configPath, original, accounts, makePds, emit, inputText, signal, activity, submissionRule, allowedActions };
    if (configPath && (config.lists?.length || accounts.listNames(config.accountDid).length)) {
      const { state, save } = accounts.load(config.accountDid, { includeEntries: false });
      if (!state.activePolicy) {
        state.syncLists = config.lists ?? [];
        save();
      }
    }
    if (['tick', 'recover'].includes(positionals[0])) {
      const mirrors = positionals[0] === 'tick'
        ? accounts.imports(config.accountDid).filter(item => item.mode === 'mirror') : [];
      const { state, save } = accounts.load(config.accountDid, {
        includeEntries: false, includePreviews: mirrors.length > 0,
      });
      if (state.paused) return emit({ action: 'skipped', reason: 'Scheduled runs are paused' });
      if (mirrors.length) {
        const reader = makePds(config);
        context.mirrorScan = reader.scan = new RunScan(signal, activity);
        reader.scan.phase('mirrors');
        const results = await syncMirrors(activeConfig(config, state), reader, mirrors, state, save, undefined, true);
        reader.scan.phase();
        for (const result of results) emit({ action: 'mirror', ...result });
        context.staleMirrors = results.filter(result => result.error).map(({ list, error, syncedAt }) => ({ list, error, syncedAt }));
      }
      const jobs = recoverOnTick || positionals[0] === 'recover'
        ? accounts.pendingJobs(config.accountDid, editorRevision(revisionOf(original), policyOf(activeConfig(config, state)))) : [];
      for (const preview of jobs.reverse()) {
        if (signal?.aborted) break;
        if (configPath && preview.suspended === 'authorization' && process.env.BSKY_AUTOMOD_APP_PASSWORD) {
          delete preview.suspended;
        }
        if (!due(preview)) continue;
        try {
          await runAccountCommand({ ...context, automatic: true, positionals: ['rules', 'once', preview.id] });
        } catch (error) {
          emit({ action: 'interrupted', runId: preview.runId, error: error.message });
        }
      }
      if (positionals[0] === 'recover') return;
    }
    return await runAccountCommand(context);
  } finally {
    db?.close();
  }
}

// Leave machine-readable command results on stdout untouched.
function terminalProgress() {
  let phase, next = 0;
  function report(force) {
    if (!activity.run) return;
    const { id, status, metrics, progress } = activity.run;
    const now = performance.now();
    if (!force && phase === metrics.phase && now < next) return;
    phase = metrics.phase;
    next = now + 250;
    console.error(JSON.stringify({ runId: id, status, metrics, progress }));
  }
  const activity = { progress: () => report(false), publish: () => report(true) };
  return activity;
}

function activeConfig(config, state) {
  return state.activePolicy ? readConfig({ ...config, lists: [], ...state.activePolicy }) : config;
}

async function runAccountCommand({ values, automatic, positionals, config, configPath, original, accounts, makePds, emit, inputText, signal, activity, submissionRule, allowedActions, staleMirrors, mirrorScan }) {
  const [command, argument, input] = positionals;
  const did = config.accountDid;
  const page = command === 'history' && argument === 'page'
    ? Object.fromEntries(positionals.slice(2).map(arg => arg.split('='))) : undefined;
  if (page?.account) page.account = await resolveAccount(page.account);
  const revision = revisionOf(original);
  const submission = command === 'submit'
    ? readSubmission(JSON.parse(argument === '-' && inputText !== undefined ? inputText : await readDraft(argument)))
    : undefined;
  const scopedPreview = command === 'rules' && argument === 'preview' && !!positionals[3];
  const includePreviews = command === 'undo' || (command === 'lists' && ['remove', 'rename'].includes(argument)) ||
    (command === 'imports' && ['snapshot', 'mirror', 'sync', 'skip', 'remove'].includes(argument)) ||
    (command === 'rules' && ['queue', 'once', 'discard', 'activate'].includes(argument));
  const cachedPage = (command === 'lists' && argument === 'inspect' || command === 'imports' && argument === 'coverage') && positionals[4];
  const includeEntries = cachedPage || scopedPreview ? false :
    command === 'lists' ? ['rename', 'why', 'inspect', 'release'].includes(argument) :
    command === 'rules' ? ['preview', 'once'].includes(argument) :
    command === 'imports' ? ['verify', 'coverage', 'preview', 'snapshot', 'mirror'].includes(argument) :
    !page && !['profiles', 'pause', 'unpause'].includes(command);
  const subject = command === 'lists' && argument === 'why' ? input : ['history', 'keep', 'resume', 'release', 'keep-mute', 'release-mute', 'resume-mute'].includes(command) ? argument : undefined;
  const previewId = command === 'rules' && ['queue', 'once', 'discard'].includes(argument) ? input : undefined;
  const { state, save, loadPreviews } = accounts.load(did, { includeEntries, includePreviews, subject, previewId,
    subjects: submission?.dids, previewSubjects: command === 'rules' && argument === 'once',
    trackReplacements: ['apply', 'tick', 'prune'].includes(command) });
  const pds = makePds(config);
  pds.scan = command === 'tick' && mirrorScan ? mirrorScan : new RunScan(signal, activity);
  const active = activeConfig(config, state);
  const submissions = () => [...accounts.members(did), ...importedMemberships(accounts.imports(did))];
  const activeRevision = policyRevision(active);
  const activePolicy = policyOf(active);
  const editRevision = editorRevision(revision, activePolicy);
  const remaining = preview => remainingCandidates(preview, accounts.runHistory(did, preview.runId));
  async function checkConfig() {
    if (configPath && revisionOf(await readFile(configPath, 'utf8')) !== revision) {
      throw new Error('Rules have changed. Reload them before saving.');
    }
  }
  // A list can be deleted and recreated with an identical name and policy.
  // Pin stale dashboard actions to the original list and its saved sources.
  function membershipRevision() {
    const [source] = accounts.imports(did, input);
    return revisionOf(JSON.stringify([did, input, accounts.listId(did, input), editRevision,
      accounts.members(did, input),
      source && [source.uri, source.mode, source.subjects, source.exceptions]]));
  }
  function checkMembership(expected) {
    if (expected !== membershipRevision()) throw new Error('Membership changed. Inspect the list again.');
  }
  if (command === 'imports') {
    if (['remove', 'skip'].includes(argument) && positionals[4]) checkMembership(positionals[4]);
    emit(await runImports({ args: positionals, active, accounts, state, save, pds, revision, editRevision, checkConfig }));
    return;
  }
  if (command === 'rules') {
    if (argument === 'show' || argument === 'active') {
      emit({ ...activePolicy, revision: editRevision });
      return;
    }
    if (argument === 'status') {
      emit({ activeRevision, pending: accounts.pendingCount(did, editRevision), ...runStatus(state, activity) });
      return;
    }
    if (argument === 'discard') {
      if (!state.previews[input]) throw new Error('This preview is no longer available.');
      delete state.previews[input];
      await save();
      emit({ discarded: input });
      return;
    }
    if (argument === 'once' || argument === 'queue') {
      const preview = state.previews?.[input];
      if (preview?.editRevision !== editRevision) throw new Error('Rules have changed. Preview the rules again.');
      const run = startRun('once', preview.revision);
      if (preview.runId) {
        run.id = preview.runId;
        preview.plan = remaining(preview);
      } else {
        delete preview.frozen;
        preview.runId = run.id;
        preview.startedAt = run.startedAt;
      }
      // Recheck older approvals as well as jobs recorded by this version.
      // Keep the original action and never add members discovered later.
      if (preview.plan.some(row => row.evidence?.some(ref => ref.uri))) {
        preview.plan = currentImportPlan(preview.plan, accounts.imports(did));
      }
      if (preview.plan.some(row => row.evidence?.some(ref => ref.kind === 'daemon'))) {
        const members = new Map(accounts.members(did).map(member => [JSON.stringify([member.list, member.did]), member]));
        preview.plan = narrowApprovedPlan(preview.plan, (ref, subject) => {
          if (ref.kind !== 'daemon') return true;
          const member = members.get(JSON.stringify([ref.source, subject]));
          return member && (!member.action || member.action === (ref.moderation ?? 'block'));
        });
      }
      delete preview.retryAt;
      delete preview.suspended;
      delete preview.error;
      if (argument === 'queue') {
        await save();
        emit({ queued: true, runId: run.id, previewId: input, paused: !!state.paused });
        return;
      }
      await runWithStatus(state, run, save, activity, pds.scan, async () => {
        try {
          pds.scan.metrics.accounts = preview.plan.length;
          const snapshot = await pds.snapshot();
          pds.scan.phase('planning');
          const plan = await reviewedPlan(preview, pds, state, snapshot);
          for (const row of plan) {
            if (row.moderation && row.action === 'hold') {
              muteEvent(state, 'mute-skipped', row.did, { ...row,
                provenance: { run: run.id, kind: run.kind, revision: run.revision, evidence: row.evidence } });
            }
          }
          // Retire skips before writing. Retrying must never expand the batch.
          preview.plan = plan.filter(row => row.action === 'create');
          // Another approved batch may have just been rate limited for the
          // same DID. Run the independent rows now and retain only the overlap.
          const delays = new Map();
          if (automatic) {
            for (const other of accounts.pendingJobs(did, editRevision)) {
              if (other.id === preview.id || !other.retryAt || due(other)) continue;
              for (const row of remaining(accounts.preview(did, other.id))) {
                delays.set(row.did, Math.max(delays.get(row.did) ?? 0, Date.parse(other.retryAt)));
              }
            }
          }
          const ready = plan.filter(row => row.action !== 'create' || !delays.has(row.did));
          await applyPlan(pds, state, snapshot, ready, save, emit, { run, signal, activity });
          preview.plan = preview.plan.filter(row => delays.has(row.did));
          if (preview.plan.length) {
            const next = preview.plan.reduce((min, row) => Math.min(min, delays.get(row.did)), Infinity);
            preview.retryAt = new Date(next).toISOString();
            run.waiting = preview.plan.length;
            run.retryAt = preview.retryAt;
          } else delete state.previews[input];
        } catch (error) {
          if (!signal?.aborted) scheduleRetry(preview, error);
          throw error;
        }
      });
      return;
    }
    const draft = JSON.parse(input === '-' && inputText !== undefined ? inputText : await readDraft(input));
    if (draft?.revision !== undefined && draft.revision !== editRevision) {
      throw new Error('Rules have changed. Reload the active rules before editing them.');
    }
    if (draft && typeof draft === 'object' && !Array.isArray(draft)) {
      if (draft.lists === undefined && active.lists?.length) draft.lists = active.lists;
      if (draft.allow === undefined) draft.allow = active.allow;
    }
    if (argument === 'snapshot') {
      const name = positionals[3].slice(5).trim();
      const policy = await normalizePolicy({ ...config, lists: [] }, draft);
      const rule = policy.rules.find(item => item.name === name);
      if (!rule?.likesOf.length) throw new Error('Choose a rule with at least one post.');
      const members = await matches({ ...policy, rules: [rule], lists: policy.lists.map(list => ({ ...list, subjects: [] })) },
        undefined, { includeDisabled: true });
      rule.subjects = [...members.keys()];
      rule.likesOf = [];
      emit(policyOf(policy, editRevision));
      return;
    }
    const selected = argument === 'preview' && positionals[3]?.slice(5).trim();
    const updated = await normalizePolicy({ ...config, lists: [] },
      selected ? singleRuleDraft(draft, selected, active) : draft);
    if (argument === 'preview') {
      // This command owns a detached view and only persists the approval.
      const report = await inspect(updated, pds, state, {
        loadMatches: selected ? subjects => accounts.ownership(did, subjects) : undefined,
        excluded: true, submissions: selected ? [] : submissions(),
      });
      // Reconciliation can also report unrelated ownership changes.
      const plan = selected ? report.plan.filter(row => row.evidence?.length) : report.plan;
      const candidates = plan.filter(row => row.action === 'create');
      // Keep every observed liker for a fixed membership, even when some
      // already have the requested action. Only creates can be queued.
      const posts = selected && updated.rules[0].likesOf;
      const frozen = posts?.length === 1 && !updated.rules[0].subjects.length
        ? { post: posts[0], subjects: plan.filter(row => row.evidence?.some(ref => ref.post === posts[0])).map(row => row.did),
          action: updated.rules[0].action ?? 'block' } : undefined;
      let previewId, snapshotId;
      if (candidates.length || frozen?.subjects.length) {
        const preview = capture(candidates, policyRevision(updated));
        const identity = revisionOf(JSON.stringify([editRevision, preview.revision, candidates, frozen]));
        const id = accounts.rememberPreview(did, { ...preview, editRevision, identity, frozen });
        if (candidates.length) previewId = id;
        if (frozen) snapshotId = id;
      }
      emit({ policy: policyOf(updated, editRevision), plan, previewId, ...(snapshotId && { snapshotId }), ...(selected && { rule: selected }) });
    } else {
      await checkConfig();
      const policy = policyOf(updated);
      if (policyRevision(policy) !== activeRevision) {
        state.previews = retainApprovals(state.previews, activePolicy, policy,
          editRevision, editorRevision(revision, policy));
        state.importReview = null;
      }
      state.activePolicy = policy;
      state.syncLists = policy.lists ?? [];
      await save();
      emit({ ...policy, revision: editorRevision(revision, policy) });
    }
    return;
  }

  if (command === 'lists') {
    const lists = active.lists ?? [];
    if (!argument) {
      emit(lists.map(list => ({ ...list, rules: active.rules.filter(rule => rule.list === list.name).map(rule => rule.name) })));
      return;
    }
    if (argument === 'rename') {
      if (positionals[4] && positionals[4] !== editRevision) throw new Error('Rules have changed. Reload before renaming.');
      await checkConfig();
      const policy = renamePolicyList(state, activePolicy, input, positionals[3], editRevision,
        updated => editorRevision(revision, updated));
      await save();
      emit(policy);
      return;
    }
    if (argument === 'why') {
      const unavailable = [];
      const current = await matches(active, undefined, { submissions: submissions(), includeDisabled: true,
        onUnavailable: source => unavailable.push(source) });
      const evidence = current.get(input) ?? [];
      const enabled = new Set(lists.filter(item => item.enabled).map(item => item.name));
      emit({ did: input, excluded: active.allow.includes(input) || input === did,
        status: state.entries[input]?.kind ?? 'untracked', mute: state.mutes[input], original: state.entries[input]?.provenance,
        ...(unavailable.length && { unavailable }), evidence, lists: [...new Set(evidence.map(ref => ref.list).filter(Boolean))].map(name => ({
          name, enabled: enabled.has(name),
        })) });
      return;
    }
    if (!lists.some(list => list.name === input)) throw new Error('Unknown list.');
    const detail = positionals[3];
    if (argument === 'remove') {
      if (positionals[4]) checkMembership(positionals[4]);
      const removed = accounts.members(did, input, [detail]).length > 0;
      if (removed) {
        withdrawApprovalEvidence(state.previews, (ref, subject) =>
          ref.kind === 'daemon' && ref.source === input && subject === detail);
        state.dropMember = { name: input, subject: detail };
        await save();
      }
      emit({ removed });
      return;
    }
    if (cachedPage) {
      const snapshotId = cachedPage.slice(9);
      const report = accounts.inspection(did, 'members', snapshotId, detail);
      if (report.name !== input) throw new Error('Choose the inspected list.');
      checkMembership(report.membershipRevision);
      // Older five-minute snapshots stored every member in one record.
      if (!report.range) membershipPage(report, detail);
      return emit({ ...report, snapshotId });
    }
    const stamp = membershipRevision();
    const { report, snapshot, plan } = await inspectList(active, input, submissions(), pds, state);
    report.membershipRevision = stamp;
    report.revision = revisionOf(JSON.stringify([stamp, report.revision]));
    if (argument === 'inspect') {
      if (detail) {
        const members = report.members;
        membershipPage(report, detail);
        if (report.range.pages > 1) {
          report.snapshotId = accounts.rememberInspection(did, 'members', { ...report, members });
        }
      }
      return emit(report);
    }
    if (detail && report.revision !== detail) throw new Error('The moderation settings have changed. Inspect the list again.');
    await applyPlan(pds, state, snapshot, plan, save, emit);
    return;
  }

  if (command === 'profiles') {
    emit(await profiles(positionals.slice(1)));
    return;
  }

  if (command === 'submit') {
    const { dids, digest, key: requestKey, action: requested } = submission;
    const list = input && active.lists?.find(item => item.name === input);
    const scope = input && accounts.listId(did, input);
    if (input && (!list || !scope)) throw new SubmissionError(404, 'Unknown list.');
    const moderation = requested ?? list?.action ?? 'block';
    if (allowedActions && !allowedActions.includes(moderation)) {
      throw new SubmissionError(403, 'This token does not allow the selected moderation action.');
    }
    // A restricted daemon cannot create members that inherit a future, disallowed list default.
    const action = allowedActions ? moderation : requested;
    const key = requestKey && scope ? revisionOf(scope + ':' + requestKey) : requestKey;
    const previous = accounts.submission(did, key);
    if (previous && previous.digest !== digest) {
      throw new SubmissionError(409, 'This requestId was already used for a different set of DIDs.');
    }
    if (previous && !previous.receipt && (previous.moderation ?? 'block') !== moderation) {
      throw new SubmissionError(409, 'The list action changed during this submission. Review it before retrying.');
    }
    if (previous?.receipt) {
      emit(previous.receipt);
      return;
    }
    if (state.paused) throw new SubmissionError(409, 'Automation is paused.');
    if (list && !list.enabled) throw new SubmissionError(409, 'List automation is disabled.');
    const run = startRun('submit', activeRevision);
    if (previous) run.id = previous.runId;
    if (key) state.submission = { key, value: { digest, runId: run.id, moderation,
      ...(previous?.membersRegistered && { membersRegistered: true }) } };
    let receipt;
    await runWithStatus(state, run, save, activity, pds.scan, async () => {
      pds.scan.metrics.accounts = dids.length;
      const snapshot = await pds.snapshot();
      pds.scan.phase('planning');
      // A late retry cannot restore removed members or overwrite an action
      // since changed by a newer submission to the same list.
      const current = list && previous?.membersRegistered && new Set(accounts.members(did, input, dids)
        .filter(member => member.action === action).map(member => member.did));
      const completed = previous ? accounts.completedSubjects(did, run.id) : new Set();
      const eligible = dids.filter(subject => !completed.has(subject) && (!current || current.has(subject)));
      const plan = await submittedPlan(active, eligible, pds, state, snapshot, submissionRule, moderation);
      if (list) {
        for (const row of plan) {
          row.evidence = [{ list: input, source: input, rule: 'Daemon submission', kind: 'daemon', run: run.id, moderation }];
        }
        if (!current) {
          const subjects = plan.map(row => row.did);
          const changed = new Set(accounts.members(did, input, subjects).filter(member =>
            (member.action ?? list.action ?? 'block') !== moderation).map(member => member.did));
          const replaced = new Set(subjects.filter(subject => changed.has(subject)));
          if (replaced.size) withdrawApprovalEvidence(loadPreviews(),
            (ref, subject) => ref.kind === 'daemon' && ref.source === input && replaced.has(subject));
          state.addMembers = { name: input, action, subjects, run: run.id };
        }
        if (key) state.submission.value.membersRegistered = true;
      }
      await applyPlan(pds, state, snapshot, plan, save, () => {}, { run, signal, activity });
      receipt = submissionReceipt(run, dids, plan, { history: accounts.runHistory(did, run.id) }, moderation);
      if (key) state.submission.value.receipt = receipt;
    });
    emit(receipt);
    return;
  }

  if (command === 'history') {
    const result = page ? accounts.historyPage(did, page) : {
      entries: [...new Set([...Object.keys(state.entries), ...Object.keys(state.mutes)])].map(did => ({
        did, ...(state.entries[did] ?? { kind: 'mute' }), ...(state.mutes[did] && { mute: state.mutes[did] }),
      })),
      events: accounts.history(did, argument),
    };
    for (const entry of result.entries) if (entry.key) entry.uri = pds.uri(entry.key);
    if (page || !argument) {
      result.interruptedBatches = accounts.pendingJobs(did, editRevision).map(preview => {
        const batch = { previewId: preview.id, runId: preview.runId, startedAt: preview.startedAt,
          retryAt: preview.retryAt, suspended: preview.suspended, failures: preview.failures, error: preview.error };
        if (!page) return { ...batch, remaining: remaining(accounts.preview(did, preview.id)) };
        const done = accounts.completedSubjects(did, preview.runId);
        if (!done.size && page.batch !== preview.id) return { ...batch, candidates: pageRange(preview.count) };
        // Edits can narrow a plan after some writes. Subtract only completed
        // DIDs that still belong to this particular approval.
        const pending = accounts.preview(did, preview.id).plan.filter(row => !done.has(row.did));
        const candidates = pageRange(pending.length, page.batch === preview.id ? page.candidates : 1);
        return { ...batch, candidates, remaining: page.batch === preview.id
          ? pending.slice(candidates.start, candidates.end) : undefined };
      });
    }
    emit({
      ...runStatus(state, activity),
      ...(state.pendingUndos?.length && { pendingUndos: state.pendingUndos }),
      ...result,
    });
    return;
  }

  if (['keep-mute', 'resume-mute', 'release-mute'].includes(command)) {
    const entry = state.mutes[argument];
    if (command === 'release-mute') {
      if (entry?.kind !== 'owned') throw new Error('There is no managed mute to release.');
      const snapshot = await pds.snapshot();
      const plan = await planMutes(pds, state, snapshot, new Map([[argument, entry]]), { release: true });
      return applyPlan(pds, state, snapshot, plan, save, emit);
    }
    if (command === 'resume-mute') {
      if (entry?.kind === 'owned' && entry.hold) {
        const { hold, reason, ...retained } = entry;
        state.mutes[argument] = retained;
      } else {
        if (!['held', 'pending'].includes(entry?.kind)) throw new Error('There is no mute hold to clear.');
        delete state.mutes[argument];
      }
    } else {
      if (!['owned', 'external'].includes(entry?.kind)) throw new Error('There is no confirmed mute to keep.');
      state.mutes[argument] = { kind: 'held', reason: 'Mute kept manually', rules: entry.rules, moderation: entry.moderation };
    }
    muteEvent(state, command === 'resume-mute' ? 'mute-resumed' : 'mute-kept', argument, entry);
    await save();
    emit({ action: command, did: argument });
    return;
  }

  if (command === 'keep' || command === 'resume') {
    const entry = state.entries[argument];
    if (command === 'keep') {
      if (!['owned', 'external'].includes(entry?.kind)) throw new Error('There is no confirmed block to keep.');
      state.entries[argument] = { kind: 'held', reason: 'Explicitly kept by the user', rules: entry.rules ?? [] };
    } else {
      if (entry?.kind !== 'held') throw new Error('This account has no hold to clear.');
      delete state.entries[argument];
    }
    recordEvent(state, command === 'keep' ? 'kept' : 'resumed', argument, entry);
    await save();
    emit({ action: command, did: argument });
    return;
  }

  if (command === 'pause' || command === 'unpause') {
    state.paused = command === 'pause';
    await save();
    emit({ paused: state.paused });
    return;
  }

  if (command === 'release') {
    const entry = state.entries[argument];
    if (entry?.kind === 'held' && !entry.pendingCreate && entry.reason === 'Released by the user') {
      emit({ action: 'hold', did: argument, reason: entry.reason });
      return;
    }
    if (!entry?.pendingCreate && !['creating', 'owned', 'deleting'].includes(entry?.kind)) {
      throw new Error('There is no tool-owned or pending block to release.');
    }
    const snapshot = await pds.snapshot();
    const plan = releasePlan(pds, state, snapshot, argument);
    await applyPlan(pds, state, snapshot, plan, save, emit);
    return;
  }

  if (command === 'undo') {
    const pending = Object.values(state.previews).find(preview => preview.runId === argument);
    const events = accounts.runHistory(did, argument);
    if (!events.some(event => ['blocked', 'muted'].includes(event.action)) &&
        !Object.values(state.entries).some(entry => entry.provenance?.run === argument)) {
      if (!pending && state.pendingUndos?.some(job => job.runId === argument)) {
        // The last release may have committed just before process exit.
        state.pendingUndos = state.pendingUndos.filter(job => job.runId !== argument);
        await save();
        emit({ completed: argument });
        return;
      }
      if (!pending) throw new Error('This run has no recorded block creates.');
      delete state.previews[pending.id];
      await save();
      emit({ discarded: pending.id });
      return;
    }
    // Cancel forward work and record the reverse operation in a single transaction.
    // A restart must never cause a requested undo to create more blocks.
    if (pending) delete state.previews[pending.id];
    const undo = { runId: argument, startedAt: new Date().toISOString() };
    state.pendingUndos = [...(state.pendingUndos ?? []).filter(job => job.runId !== argument), undo];
    await save();
    if (pending) emit({ discarded: pending.id });
    try {
      const unavailable = [];
      const coverage = active.lists?.length ? await matches(active, undefined, { submissions: submissions(),
        onUnavailable: source => unavailable.push(source) }) : new Map();
      const snapshot = await pds.snapshot();
      const muteTargets = new Map(), skipped = [];
      for (const event of events.filter(item => item.action === 'muted')) {
        const entry = state.mutes[event.did];
        if (entry?.kind === 'owned' && entry.provenance?.run === argument) muteTargets.set(event.did, entry);
        else skipped.push({ action: 'skipped', did: event.did, reason: 'This run no longer owns the mute' });
      }
      const muteRows = await planMutes(pds, state, snapshot, muteTargets, { release: true, undo: true, allowPartial: true });
      const blocks = events.some(item => item.action === 'blocked') ||
        Object.values(state.entries).some(entry => entry.kind === 'creating' && entry.provenance?.run === argument);
      const blockRows = blocks || (!muteTargets.size && !skipped.length) ? undoPlan(argument, pds, state, snapshot, events) : [];
      const deferred = new Set();
      const plan = [...blockRows, ...muteRows, ...skipped].map(row => {
        if (row.action !== 'delete') return row;
        const changed = row.moderation ? row.before & ~row.after : 0;
        const touchesAction = ref => row.moderation ? !!(masks[ref.moderation] & changed) :
          (ref.moderation ?? 'block') === 'block';
        const uncertain = unavailable.filter(touchesAction);
        if (uncertain.length) {
          for (const source of uncertain) deferred.add(source.rule);
          return { action: 'skipped', did: row.did, reason: 'Source unavailable. Retry Undo.' };
        }
        const current = new Set(coverage.get(row.did)?.filter(touchesAction).map(ref => ref.list));
        const original = ((row.moderation ? state.mutes : state.entries)[row.did].provenance?.evidence ?? [])
          .filter(touchesAction);
        const named = original.some(ref => ref.list);
        if (current.size > 1 || [...current].some(list => list ? !original.some(ref => ref.list === list) : named)) {
          return { action: 'skipped', did: row.did, reason: 'Another active source still requires this action' };
        }
        return row;
      });
      await applyPlan(pds, state, snapshot, plan, save, emit);
      if (muteRows.some(row => row.needsMuteGrant)) {
        throw new Error('Undo incomplete. Enable muting in Settings and retry Undo.');
      }
      if (muteRows.some(row => row.hiddenMute || row.muteUnavailable)) {
        throw new Error('Undo incomplete. Retry when direct mute settings are available.');
      }
      if (deferred.size) throw new Error('Undo incomplete. Retry when these rules are available: ' + [...deferred].join(', '));
      state.pendingUndos = state.pendingUndos.filter(job => job !== undo);
      if (!state.pendingUndos.length) delete state.pendingUndos;
    } catch (error) {
      undo.error = error.message;
      throw error;
    } finally {
      await save();
    }
    return;
  }

  if (command === 'prune') {
    // Bind approval to the exact before/after changes, including the owned
    // record identities. A subsequent apply always recomputes from live data.
    const { snapshot, plan, unavailable } = await inspect(active, pds, state, {
      prune: true, submissions: submissions(), allowPartial: true,
    });
    const changes = plan.filter(row => row.action === 'create' || row.action === 'delete');
    const identity = changes.map(row => [row, row.moderation
      ? state.mutes[row.did]?.provenance?.run
      : [state.entries[row.did]?.key, state.entries[row.did]?.cid]]);
    const review = revisionOf(JSON.stringify([did, editRevision, identity, unavailable]));
    if (argument === 'preview') {
      const skipped = plan.filter(row => row.needsMuteGrant || row.muteUnavailable || row.hiddenMute);
      return emit({ revision: review, changes, unavailable, ...(skipped.length && { skipped }) });
    }
    if (review !== input) throw new Error('The proposed changes have changed. Review additions and removals again.');
    await checkConfig();
    const run = startRun('apply', activeRevision);
    if (unavailable.length) run.unavailable = unavailable;
    await runWithStatus(state, run, save, activity, pds.scan, () =>
      applyPlan(pds, state, snapshot, plan, save, emit, { run, signal, activity }));
    return;
  }

  if (command === 'plan') {
    const { plan, unavailable } = await inspect(active, pds, state, {
      prune: values.prune, submissions: submissions(), allowPartial: true,
    });
    for (const source of unavailable) emit({ action: 'source-unavailable', ...source });
    for (const item of plan) emit(item);
    return;
  }

  const run = startRun(command, activeRevision);
  if (staleMirrors?.length) run.staleMirrors = staleMirrors;
  await runWithStatus(state, run, save, activity, pds.scan, async () => {
    signal?.throwIfAborted();
    const { snapshot, plan, unavailable } = await inspect(active, pds, state, {
      signal, prune: values.prune, submissions: submissions(), allowPartial: true,
    });
    signal?.throwIfAborted();
    if (unavailable.length) {
      run.unavailable = unavailable;
      for (const source of unavailable) emit({ action: 'source-unavailable', ...source });
    }
    // Hosted recovery and policy checks run on separate clocks. Re-read the
    // approved jobs after recovery, including any delays just set by this tick.
    const reserved = new Set();
    if (command === 'tick' && plan.some(row => row.action === 'create')) {
      for (const job of accounts.interruptedPreviews(did)) {
        if (job.editRevision !== editRevision) continue;
        for (const row of remaining(job)) reserved.add(row.did);
      }
    }
    const ready = plan.filter(row => row.action !== 'create' || !reserved.has(row.did));
    await applyPlan(pds, state, snapshot, ready, save, emit, { run, signal, activity });
  });
}

// Only a matching live attempt may override the durable running marker.
export function runStatus(state, activity) {
  let lastRun = state.lastRun;
  if (lastRun?.status === 'running') {
    const current = activity?.run;
    if (current?.id === lastRun.id && current.startedAt === lastRun.startedAt) {
      lastRun = structuredClone(current);
    } else {
      lastRun = { ...lastRun, status: 'interrupted' };
      delete lastRun.progress;
    }
  }
  return { account: state.account, paused: state.paused ?? false, lastRun };
}

function startRun(kind, revision) {
  return { id: randomUUID(), startedAt: new Date().toISOString(), status: 'running', kind, revision };
}

async function runWithStatus(state, run, save, activity, scan, work) {
  run.metrics = scan.metrics;
  if (activity?.started && run.kind === 'apply') run.background = true;
  state.lastRun = run;
  await save();
  if (activity) {
    activity.run = run;
    activity.publish?.();
    activity.started?.({ runId: run.id });
  }
  try {
    await work();
    run.status = run.waiting ? 'waiting' :
      run.unavailable?.length || run.staleMirrors?.length || run.progress?.skipped ? 'partial' : 'complete';
  } catch (error) {
    run.status = scan.signal?.aborted && error === scan.signal.reason ? 'stopped' : 'failed';
    if (run.status !== 'stopped') run.error = error.message;
    throw error;
  } finally {
    scan.phase();
    run.finishedAt = new Date().toISOString();
    try {
      await save();
    } finally {
      activity?.publish?.();
    }
  }
}

export function validPruneArgs(args) {
  return args[0] === 'prune' && ((args.length === 2 && args[1] === 'preview') ||
    (args.length === 3 && args[1] === 'apply' && typeof args[2] === 'string' && /^[a-f0-9]{64}$/.test(args[2])));
}

function validInvocation(args, prune) {
  const [command, argument] = args;
  const count = args.length;
  if (prune && !['plan', 'apply'].includes(command)) return false;
  if (command === 'prune') return validPruneArgs(args);
  if (command === 'rules') return validRuleArgs(args);
  if (command === 'undo') return count === 2 && idPattern.test(argument);
  if (command === 'submit') return count === 2 || (count === 3 && validListName(args[2]));
  if (command === 'lists') return validListArgs(args);
  if (command === 'imports') return validImportArgs(args);
  if (command === 'profiles') return count >= 2 && count <= 26 && args.slice(1).every(did => didPattern.test(did));
  if (command === 'history') return validHistoryArgs(args);
  if (['keep', 'resume', 'release', 'keep-mute', 'resume-mute', 'release-mute'].includes(command)) return count === 2 && didPattern.test(argument);
  return ['plan', 'apply', 'tick', 'recover', 'pause', 'unpause'].includes(command) && count === 1;
}

function countSkip(progress, reason) {
  progress.skipped = (progress.skipped ?? 0) + 1;
  const counts = progress.skipReasons ??= {};
  counts[reason] = (counts[reason] ?? 0) + 1;
}

async function applyPlan(pds, state, snapshot, plan, save, emit, { run, signal, activity } = {}) {
  if (run) {
    const total = plan.reduce((n, row) => n + Number(row.action === 'create' || row.action === 'delete'), 0);
    run.progress = { total, created: 0, removed: 0, includesRemovals: plan.some(row => row.action === 'delete') };
    if (plan.some(row => row.moderation)) run.progress.muted = 0;
    if (plan.some(row => row.needsMuteGrant)) run.progress.needsMuteGrant = true;
    for (const row of plan) {
      if (row.action === 'hold' && (row.muteUnavailable || row.needsMuteGrant || row.hiddenMute || run.kind === 'once')) {
        countSkip(run.progress, row.reason);
      }
    }
  }
  if (run) pds.scan.phase('writes');
  for (const item of plan) emit(item);
  await save();
  activity?.progress?.();
  if (plan.some(({ action }) => action === 'create' || action === 'delete')) {
    signal?.throwIfAborted();
    await pds.login(process.env.BSKY_AUTOMOD_APP_PASSWORD);
    // execute emits only after the remote operation and its SQLite checkpoint.
    await execute(pds, state, snapshot, plan, save, event => {
      if (run && event.action === 'hold') countSkip(run.progress, event.reason);
      if (run && event.applied) {
        run.progress[event.applied === 'create' ? 'created' : 'removed']++;
        if (event.moderation && event.applied === 'create') run.progress.muted = (run.progress.muted ?? 0) + 1;
      }
      activity?.progress?.();
      emit(event);
    }, run, signal);
  }
}

async function readDraft(path) {
  if (path !== '-') return readFile(path, 'utf8');
  process.stdin.setEncoding('utf8');
  let contents = '';
  for await (const chunk of process.stdin) contents += chunk;
  return contents;
}
