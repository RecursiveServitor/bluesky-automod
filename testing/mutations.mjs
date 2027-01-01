// Fixed behavioral regressions from the audit. Each must fail the intended
// test in a disposable copy. Broken setup, syntax errors and timeouts are errors.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const host = 'hosted/app.test.mjs';
const recovery = 'testing/recovery.test.mjs';
const browsers = 'testing/browsers.mjs';
const moderation = 'testing/moderation.test.mjs';
const perf = 'testing/performance.test.mjs';
const batches = 'testing/batched.property.test.mjs';
const cases = [
  ['cancel-likes', 'pds.mjs', 'listLikes(post, scan ?? { signal })', 'listLikes(post)',
    perf, 'stop inside the first page'],
  ['cache-publish', 'reconcile.mjs', 'update?.publish();', 'void update;',
    batches, 'confirmed batches advance the cache'],
  ['cache-unknown', 'pds.mjs', 'commit = result.commit;', 'commit = snapshot.commit;',
    batches, 'lost batch responses never advance'],
  ['scan-count', 'pds.mjs', 'scan.metrics.likes += result[field].length', 'scan.metrics.likes++',
    'cli.test.mjs', 'standalone progress reports phase counts'],
  ['batch-commit', 'pds.mjs', 'swapCommit: contentId(commit)', "swapCommit: 'stale'",
    batches, '1000 blocks and unblocks'],
  ['batch-result-uri', 'pds.mjs', 'row.uri !== this.uri(write.rkey)', 'false',
    batches, 'an unexpected result URI'],
  ['mute-concurrency', 'reconcile.mjs', 'const muteConcurrency = 4', 'const muteConcurrency = 8',
    moderation, 'private mute waves'],
  ['mute-refresh', 'pds.mjs', 'this.refreshing ??= xrpc', 'this.refreshing = xrpc',
    batches, 'overlapping mute calls'],
  ['source-bound', 'pds.mjs', 'Math.min(inputs.length, 4)', 'inputs.length',
    perf, 'public reads stop scheduling'],
  ['scoped-submit', 'commands.mjs', 'subjects: submission?.dids', 'subjects: undefined',
    perf, 'small submissions and rule previews'],
  ['pending-summary', 'commands.mjs', 'if (!done.size && page.batch !== preview.id)', 'if (false)',
    perf, 'pending summaries avoid reading'],
  ['cached-tenant', 'history.mjs', '[args, through, start]', '[through, start]',
    perf, 'cached history rechecks ownership'],
  ['dirty-rollback', 'state.mjs', 'if (rows[id] !== value) dirty.add(id);', 'if (false) dirty.add(id);',
    perf, 'selective checkpoints preserve independent scopes'],
  ['pause-recovery', 'hosted/app.mjs', 'worker.controller.abort(reason);', "if (worker.command === 'apply') worker.controller.abort(reason);",
    host, 'pause waits for a write'],
  ['pending-undo', 'reconcile.mjs', 'if (state.pendingUndos?.some', 'if (false && state.pendingUndos?.some',
    recovery, 'an offline Undo prevents replay before'],
  ['inventory-host', 'hosted/inventory.mjs', ' || entry.origin !== origin', '',
    'testing/pds.property.test.mjs', 'inventory reuse requires'],
  ['inventory-head', 'hosted/inventory.mjs', ' || entry.commit !== commit', '',
    'testing/pds.property.test.mjs', 'inventory reuse requires'],
  ['prune-grant', 'moderation.mjs', 'read.length && allowPartial', 'wanted.size && allowPartial',
    moderation, 'a missing mute grant defers'],
  ['reviewed-list', 'commands.mjs', '[stamp, report.revision]', '[report.revision]',
    'testing/audit.test.mjs', 'recreating a list invalidates'],
  ['prune-review', 'commands.mjs', 'if (review !== input)', 'if (false)',
    'testing/improvements.test.mjs', 'prune checks every reviewed'],
  ['list-default', 'hosted/extensions.mjs', 'body.inherit ? undefined : moderation', 'moderation',
    'testing/improvements.test.mjs', 'post previews inherit defaults'],
  ['recovery-bound', 'hosted/app.mjs', 'activeRecoveries < maxChecks', 'true',
    'testing/improvements.test.mjs', 'overlapping recovery passes stay bounded'],
  ['shared-scope', 'review.mjs', '!uncertainMute && !excluded && managesMute', '!sharedMute && !uncertainMute && !excluded && managesMute',
    'testing/improvements.property.test.mjs', 'overlapping partial mutes release exactly'],
  ['token-edits', 'dashboard/app.js', 'if (!edited.has(box)) box.checked', 'box.checked',
    browsers, 'chromium token choices survive'],
  ['late-preview', 'dashboard/app.js', "invalidate($('result-view'));", '',
    browsers, 'chromium late previews'],
  ['stale-read-error', 'dashboard/operations.js', 'catch (error) {\n    if (reads.get(region) !== current || !region.isConnected) return;', 'catch (error) {',
    browsers, 'chromium history keeps errors local'],
  ['run-page-flash', 'dashboard/app.js', 'return readPanel(content,', 'content.replaceChildren(); return readPanel(content,',
    browsers, 'chromium previews exactly one filtered rule'],
  ['token-action', 'commands.mjs', 'allowedActions && !allowedActions.includes(moderation)', 'false', host, 'daemon permissions apply'],
  ['pinned-members', 'commands.mjs', 'allowedActions ? moderation : requested', 'requested', host, 'daemon permissions apply'],
  ['session-owner', 'hosted/store.mjs', 'WHERE did=? AND public_id=? AND expires>? RETURNING id', 'WHERE ? IS NOT NULL AND public_id=? AND expires>? RETURNING id',
    host, 'session inventory and remote sign-out'],
  ['credential-binding', 'hosted/credentials.mjs', "'automod.oauth.v1', space, name", "'automod.oauth.v1', space",
    'hosted/backup.test.mjs', 'legacy migration seals'],
  ['key-retirement', 'hosted/signing.mjs', 'unknown || key.grants || key.flows', 'unknown || key.flows',
    'hosted/oauth.test.mjs', 'AT Protocol SDK exchanges'],
  ['single-rule-scope', 'commands.mjs', 'submissions: selected ? [] : submissions()', 'submissions: submissions()',
    moderation, 'scoped approvals exclude saved daemon'],
  ['single-rule-candidates', 'review.mjs', 'rules,\n    lists: (draft.lists', 'rules: draft.rules,\n    lists: (draft.lists',
    moderation, 'rule= previews and applies'],
  ['group-history', 'history.mjs', "IN ('blocked','muted')", "IN ('blocked','muted','released')",
    'testing/state.property.test.mjs', 'run summaries and details'],
  ['mute-baseline', 'moderation.mjs', 'entry?.baseline ?? now.mask', 'entry?.baseline ?? 0',
    moderation, 'release and undo restore manual scopes'],
  ['mute-race', 'reconcile.mjs', 'current.mask !== before', 'false',
    moderation, 'outside edits, including races'],
  ['mute-grant', 'hosted/oauth.mjs', 'params.get(\'aud\') !== audience', 'false',
    host, 'muting is opt-in'],
  ['mute-flag', 'pds.mjs', 'onlyQuoteposts: !!(mask & 2)', 'onlyQuoteposts: false',
    host, 'muting is opt-in'],
  ['mute-overlap', 'actions.mjs', 'mask |= masks[ref.moderation]', 'mask = masks[ref.moderation]',
    moderation, 'overlap is order independent'],
  ['preview-ownership', 'hosted/extensions.mjs', '!store.ownsPreview(id, body.id)', 'false',
    host, 'extension panels independently'],
  ['preserve-approvals', 'review.mjs', 'return kept;', 'return {};',
    recovery, 'policy edits narrow approved jobs'],
  ['recycled-post', 'extension/inline.js', 'target(anchor) !== original', 'false',
    browsers, 'chromium inline controls'],
  ['list-assignment', 'hosted/extensions.mjs', 'item.list === list', 'true',
    host, 'extension manages individual blocks'],
  ['stream-isolation', 'hosted/events.mjs', 'broadcast(group, frame(did, refresh));',
    'for (const target of groups.values()) broadcast(target, frame(did, refresh));',
    host, 'event streams isolate accounts'],
  ['session-recheck', 'hosted/events.mjs', '!store.browserActive(browser)', 'false',
    host, 'event streams isolate accounts'],
  ['locked-history', 'hosted/app.mjs', "case 'history': case 'connection':", "case 'connection':",
    host, 'a writer excludes competing writes'],
  ['unconfirmed-progress', 'commands.mjs', 'total, created: 0, removed: 0', 'total, created: 1, removed: 0',
    host, 'dashboard progress counts only committed writes'],
  ['popup-action', 'extension/popup.js', "'release', 'Release this owned block", "'keep', 'Release this owned block",
    browsers, 'chromium dashboard'],
  ['dashboard-pairing', 'dashboard/app.js', "{ action: 'pair', label:", "{ action: 'disabled', label:",
    browsers, 'chromium dashboard'],
  ['scheduled-recovery', 'hosted/scheduler.mjs', 'setInterval(recover, 5000)', 'undefined',
    'hosted/scheduler.test.mjs', 'startup, recurring recovery'],
  ['daemon-protection', 'reconcile.mjs', 'prune && !independent', 'prune', host, 'submission tokens authorize'],
  ['history-following-page', 'history.mjs', 'total - through + changes.start', 'changes.start',
    'testing/state.property.test.mjs', 'history pages cover'],
  ['unapproved-job', 'state.mjs', "WHERE json_extract(p.value, '$.runId') IS NOT NULL", 'WHERE 1=1',
    host, 'the due queue drains'],
  ['incomplete-review', 'hosted/extensions.mjs', 'rows.slice(range.start, range.end)', 'rows.slice(0, range.end - range.start)',
    host, 'extension review pages'],
  ['held-recheck', 'review.mjs', "new Set(events.filter(event => event.action === 'blocked').map(event => event.did))",
    'new Set()', 'cli.test.mjs', 'Block once resumes'],
  ['sync-disabled', 'imports.mjs', '(scheduled && !enabled.has(source.list))', 'false',
    recovery, 'automatic checks skip disabled'],
  ['scope-filter', 'imports.mjs', "exceptions: action === 'mirror' ? [...exceptions] : skipped", 'exceptions: skipped',
    'cli.test.mjs', 'import inspection is frozen'],
  ['self-exclusion', 'pds.mjs', 'new Set([config.accountDid, ...config.allow])', 'new Set(config.allow)',
    'cli.test.mjs', 'one-time approval uses'],
  ['list-overlap', 'commands.mjs', 'current.size > 1 || ', 'false || ', recovery, 'undo preserves a block shared'],
  ['multi-job', 'commands.mjs', 'for (const preview of jobs.reverse())', 'for (const preview of jobs.reverse().slice(0, 1))',
    host, 'the due queue drains'],
  ['retry-floor', 'batches.mjs', 'Math.max(error.retryAfter ?? 0,', 'Math.max(0,',
    'testing/lists.property.test.mjs', 'job delays persist'],
  ['trim-post-preview', 'hosted/extensions.mjs', 'allow: policy.allow, lists: [], rules:', 'allow: [], lists: [], rules:',
    host, 'extension manages individual'],
  ['release-intent', 'review.mjs', "if (entry?.kind !== 'creating') return plan;", 'if (true) return plan;',
    recovery, 'Release survives recovery after interruption before'],
  ['wrong-owner', 'reconcile.mjs', 'previous && previous.provenance?.run === run?.id', 'previous',
    recovery, 'the daemon receives credit'],
  ['overlapping-retries', 'commands.mjs', 'if (automatic) {', 'if (false) {',
    recovery, 'overlapping batches respect'],
  ['retry-bypass', 'commands.mjs', '!reserved.has(row.did)', 'true',
    recovery, 'standalone tick respects'],
];

const cwd = await mkdtemp(join(tmpdir(), 'automod-mutations-'));
function passes(file, name) {
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern', name, file], {
    cwd, encoding: 'utf8', timeout: 90000, env: { ...process.env, FC_SEED: '27122026', FC_PATH: '', FC_RUNS: '80' },
  });
  if (result.error) throw result.error;
  const match = result.stdout.split('\n').find(line => /^(not )?ok \d+ - /.test(line) && line.includes(name));
  if (!match || match.includes('# SKIP') || result.status !== Number(match.startsWith('not ok')) ||
      /testTimeoutFailure|cancelledByParent/.test(result.stdout)) {
    throw new Error('Invalid test run for ' + name + '\n' + result.stdout + result.stderr);
  }
  return result.status === 0;
}

try {
  const paths = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const path of paths) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await copyFile(path, join(cwd, path));
  }
  await symlink(resolve('node_modules'), join(cwd, 'node_modules'), 'dir');
  const verified = new Set();
  const survived = [];
  for (const [label, source, before, after, file, name] of cases) {
    const path = join(cwd, source);
    const original = await readFile(path, 'utf8');
    assert.equal(original.split(before).length, 2, 'Update stale or ambiguous mutation ' + label);
    if (!verified.has(name)) {
      assert.ok(passes(file, name), 'Baseline failed for ' + name);
      verified.add(name);
    }
    await writeFile(path, original.replace(before, after));
    execFileSync(process.execPath, ['--check', path]);
    const missed = passes(file, name);
    await writeFile(path, original);
    if (missed) survived.push(label);
    console.log(missed ? 'MISSED' : 'Caught', label);
  }
  console.log('Caught ' + (cases.length - survived.length) + ' of ' + cases.length + ' targeted mutations.');
  assert.deepEqual(survived, []);
} finally {
  await rm(cwd, { force: true, recursive: true });
}
