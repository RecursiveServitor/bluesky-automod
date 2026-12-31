import { actions } from '../actions.mjs';
import { inventoryCache } from './inventory.mjs';
import { accountEvents } from './events.mjs';
import { api, bodyOf, RequestError, responseHeaders, send, serveAsset } from '../dashboard/http.mjs';
import { runCommand, runStatus, validPruneArgs } from '../commands.mjs';
import { didPattern, Pds, resolveAccount } from '../pds.mjs';
import { fileRuleActions, idPattern, validRuleArgs } from '../review.mjs';
import { SubmissionError } from '../submission.mjs';
import { flowSeconds, sessionSeconds } from './store.mjs';
import { validListArgs, validListName } from '../lists.mjs';
import { validImportArgs } from '../imports.mjs';
import { validHistoryArgs } from '../history.mjs';
import { validDeviceArgs, deviceCommand, extensionRequest } from './extensions.mjs';
import { extensionArchive } from '../extension/build.mjs';

const browserCookie = '__Host-automod';
const flowCookie = '__Host-automod-flow';

function browserLabel(agent = '') {
  const name = /Edg[AiOS]*\//.test(agent) ? 'Edge' : /Firefox|FxiOS/.test(agent) ? 'Firefox' :
    /Chrome|CriOS/.test(agent) ? 'Chrome' : agent.includes('Safari') ? 'Safari' : 'Browser';
  const platform = ['Android', 'iPhone', 'iPad', 'Windows', 'Macintosh', 'Linux'].find(os => agent.includes(os));
  return platform ? name + ' on ' + platform : name;
}

function cookies(request) {
  return new Map((request.headers.cookie ?? '').split(';').map(part => part.trim().split('=', 2)));
}

function cookie(name, value, seconds) {
  return name + '=' + value + '; Path=/; Max-Age=' + seconds + '; Secure; HttpOnly; SameSite=Lax';
}

function redirect(response, location, newCookies = []) {
  if (newCookies.length) response.setHeader('Set-Cookie', newCookies);
  response.writeHead(303, { Location: location });
  response.end();
}

function validRemoteArgs(args, draft) {
  if (!Array.isArray(args) || !args.every(value => typeof value === 'string')) return false;
  const [command, argument, input] = args;
  if (command === 'extension') return validDeviceArgs(args);
  const optionalList = args.length === 2 || (args.length === 3 && validListName(input));
  if (command === 'submission-token') {
    if (argument === 'rotate' && args.length >= 4) {
      return (args.length === 4 || (args.length === 5 && validListName(input))) && args.at(-2) === '--actions';
    }
    return optionalList && ['status', 'rotate', 'revoke'].includes(argument);
  }
  if (command === 'submit') return optionalList && argument === '-' && !!draft;
  if (command === 'prune') return validPruneArgs(args);
  if (command === 'lists') return validListArgs(args);
  if (command === 'imports') return validImportArgs(args);
  if (command === 'rules') {
    return validRuleArgs(args) && (!fileRuleActions.includes(argument) ||
      (input === '-' && draft && typeof draft === 'object' && !Array.isArray(draft)));
  }
  if (command === 'undo' || command === 'stop') return args.length === 2 && idPattern.test(argument);
  if (command === 'profiles') return args.length >= 2 && args.length <= 26 &&
    args.slice(1).every(did => did.length <= 2048 && didPattern.test(did));
  if (command === 'history') return validHistoryArgs(args);
  if (['keep', 'release', 'resume', 'keep-mute', 'resume-mute', 'release-mute'].includes(command)) return args.length === 2 && didPattern.test(argument);
  if (['plan', 'apply'].includes(command)) return args.length === 1 || (args.length === 2 && argument === '--prune');
  return ['tick', 'recover', 'progress', 'pause', 'unpause', 'connection', 'disconnect'].includes(command) && args.length === 1;
}

// These commands only read snapshots. Previews persist approval state and
// must remain serialized with all other writes.
function isReadOnly([command, action]) {
  switch (command) {
    case 'history': case 'connection': case 'profiles': case 'plan': case 'progress':
      return true;
    case 'prune': return action === 'preview';
    case 'rules': return ['show', 'active', 'status', 'snapshot'].includes(action);
    case 'lists': return !action || ['why', 'inspect'].includes(action);
    case 'imports': return !action || ['discover', 'verify', 'coverage', 'inspect', 'exceptions'].includes(action);
    case 'submission-token': return action === 'status';
    default: return false;
  }
}

export function createHostedApp({ origin, store, oauth, findAccount = resolveAccount, run = runCommand }) {
  const inventory = inventoryCache();
  const running = new Map();
  function status(did) {
    const { state } = store.accounts.load(did, { includeEntries: false });
    return runStatus(state, running.get(did));
  }
  const events = accountEvents(store, status);
  const background = new Set();
  const workers = new Map();
  const nextCheck = new Map();
  let activeChecks = 0;
  let activeRecoveries = 0;
  let latestTick = 0;
  const maxChecks = 4;
  let startingLogins = 0;
  const callbacks = new Set();

  function sessions(did, args, browser) {
    requireInvite(did);
    const [, action, id] = args;
    if (args.length === 2 && action === 'list') {
      return { browsers: store.sessions(did, browser), extensions: store.extensions(did) };
    }
    if (args.length === 3 && action === 'revoke' && typeof id === 'string' && idPattern.test(id)) {
      const session = store.revokeSession(did, id);
      if (session) events.revoke(session);
      return { revoked: !!session || store.revokeExtension(did, id), signedOut: !!session && session.id === browser?.id };
    }
    if (args.length === 2 && action === 'revoke-all') {
      const removed = store.signOutEverywhere(did);
      for (const flow of callbacks) if (flow.did === did) flow.cancelled = true;
      events.publish(did);
      return { ...removed, signedOut: !!browser };
    }
    throw new RequestError(400, 'Choose list, revoke with an ID, or revoke-all.');
  }

  async function withAccount(did, work) {
    if (running.has(did)) throw new RequestError(409, 'Another command is running for this account. Try again shortly.');
    const activity = {
      publish: () => events.publish(did),
      progress: () => events.progress(did),
    };
    running.set(did, activity);
    try {
      return await work(activity);
    } finally {
      running.delete(did);
      // Run boundaries publish their own snapshots, including between jobs.
      if (!activity.run) events.publish(did);
    }
  }

  async function initialize(did) {
    if (store.accounts.config(did)) return;
    const config = { accountDid: did, pds: await oauth.resolvePds(did), allow: [], rules: [] };
    store.accounts.importAccount(did, JSON.stringify(config));
  }

  function requireInvite(did) {
    if (!store.admitted(did)) throw new RequestError(403, 'This Bluesky account is not invited.');
  }

  async function revokeGrant(did, credential) {
    inventory.drop(did);
    try {
      if (credential) await oauth.revokeGrant(did, credential);
      return { authorized: false, revocationConfirmed: true };
    } catch {
      return { authorized: false, revocationConfirmed: false };
    }
  }

  async function stopWorker(did) {
    const worker = workers.get(did);
    if (!worker) return;
    const reason = new Error(worker.command === 'apply' ? 'Run stopped by operator.' : 'Automatic work stopped by operator.');
    const activity = running.get(did);
    if (activity) activity.stopped ??= reason;
    worker.controller.abort(reason);
    await worker.done;
  }

  function startWorker(did, command) {
    const controller = new AbortController();
    const done = operate(did, [command], undefined, { signal: controller.signal })
      .catch(() => {
        // A running command records its own failure or interruption.
      })
      .finally(() => workers.delete(did));
    workers.set(did, { controller, done, command });
    return done;
  }

  async function muteAccess(did) {
    return await oauth.hasMutes?.(did) ? { muteAuthorized: true } : {};
  }

  async function operate(did, args, draft, { signal, submissionRule, started, allowedActions } = {}) {
    if (args[0] === 'stop') {
      requireInvite(did);
      if (workers.get(did)?.command !== 'apply' || running.get(did)?.run?.id !== args[1]) {
        throw new RequestError(409, 'This run is no longer active.');
      }
      await stopWorker(did);
      return [status(did)];
    }
    const editsApproval = args[0] === 'undo' || (args[0] === 'rules' && ['discard', 'activate'].includes(args[1]));
    if (['pause', 'disconnect'].includes(args[0]) || (editsApproval && workers.get(did)?.command === 'recover')) {
      await stopWorker(did);
    }
    const work = async activity => {
      if (started) activity.started = started;
      requireInvite(did);
      if (args[0] === 'connection') return [{ authorized: await oauth.hasGrant(did), ...await muteAccess(did) }];
      if (args[0] === 'disconnect') return [await revokeGrant(did, store.takeGrant(did))];
      if (!store.accounts.config(did)) {
        throw new RequestError(409, 'Sign in with this account once before running commands.');
      }
      if (args[0] === 'progress') return [status(did)];
      if (args[0] === 'submission-token') {
        const scoped = args.length >= 4;
        const list = scoped && args.length === 4 ? undefined : args[2];
        if (list !== undefined && (!validListName(list) || !store.accounts.listId(did, list))) {
          throw new RequestError(404, 'Unknown list.');
        }
        if (args[1] === 'rotate') {
          const selected = scoped ? args.at(-1).split(',') : undefined;
          if (selected && (new Set(selected).size !== selected.length || !selected.every(item => actions.includes(item)))) {
            throw new RequestError(400, 'Select one or more valid daemon actions.');
          }
          const token = store.rotateSubmissionToken(did, list, selected?.length === actions.length ? null : selected);
          return [{ ...store.tokenStatus(did, list), token }];
        }
        if (args[1] === 'revoke') store.revokeSubmissionToken(did, list);
        return [store.tokenStatus(did, list)];
      }
      if (args[0] === 'submit' && !await oauth.hasGrant(did)) {
        throw new RequestError(403, 'Connect Bluesky block automation first.');
      }
      const result = [];
      let muteGrant;
      try {
        await run(args, {
          signal, activity, recoverOnTick: false, submissionRule, allowedActions,
          accounts: store.accounts,
          expectedAccount: did,
          emit: started ? () => {} : row => result.push(row),
          inputText: draft === undefined ? undefined : JSON.stringify(draft),
          makePds: config => new Pds(config, {
            inventory, readFetch: oauth.safeFetch,
            canMute: () => muteGrant ??= oauth.hasMutes(did),
            resolveOrigin: () => oauth.resolvePds(did),
            openOAuthSession: async pdsOrigin => {
              if (!await oauth.hasGrant(did)) {
                throw Object.assign(new Error('Connect Bluesky block automation first.'), { authorization: true });
              }
              return oauth.connect(did, pdsOrigin);
            },
          }),
        });
      } catch (error) {
        if (error instanceof SubmissionError) throw new RequestError(error.status, error.message);
        throw new RequestError(error.message.startsWith('Rules have changed.') ? 409 : 422, error.message);
      }
      return result;
    };
    return isReadOnly(args) ? work(running.get(did)) : withAccount(did, work);
  }

  // Acknowledge only after the run is durably started. Subsequent failures
  // are reported through lastRun, even if the initiating browser goes away.
  function startApply(did) {
    if (running.has(did) || workers.has(did)) throw new RequestError(409, 'Another command is running for this account. Try again shortly.');
    const started = Promise.withResolvers();
    const controller = new AbortController();
    const done = operate(did, ['apply'], undefined, { started: started.resolve, signal: controller.signal })
      .catch(started.reject)
      .finally(() => {
        background.delete(done);
        workers.delete(did);
      });
    workers.set(did, { controller, done, command: 'apply' });
    background.add(done);
    return started.promise;
  }

  async function startFlow(response, did, mode, browserId, oldFlow) {
    requireInvite(did);
    store.endFlow(oldFlow);
    const flow = store.startFlow(did, mode, browserId);
    if (!flow) throw new RequestError(429, 'Too many sign-ins are pending. Try again shortly.');
    try {
      const url = await oauth.authorize(flow.id, did, mode);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid authorization URL.');
      response.setHeader('Set-Cookie', cookie(flowCookie, flow.value, flowSeconds));
      return { url: url.href };
    } catch {
      store.endFlow(flow.value);
      throw new RequestError(502, 'The Bluesky authorization service could not be reached.');
    }
  }

  async function beginLogin(response, account, oldFlow) {
    if (typeof account !== 'string' || !account.trim() || account.length > 2048) {
      throw new RequestError(400, 'Enter your Bluesky handle or account DID.');
    }
    if (startingLogins >= 10) throw new RequestError(429, 'Too many sign-ins are starting. Try again shortly.');
    startingLogins++;
    try {
      let did;
      try {
        did = await findAccount(account);
      } catch {
        throw new RequestError(400, 'This Bluesky account could not be resolved.');
      }
      return await startFlow(response, did, 'login', null, oldFlow);
    } finally {
      startingLogins--;
    }
  }

  async function finishFlow(requestCookies, browser, params, response, agent) {
    const value = requestCookies.get(flowCookie);
    const flow = store.claimFlow(value);
    const expiredFlow = cookie(flowCookie, '', 0);
    if (!flow) return redirect(response, '/?auth=failed', [expiredFlow]);
    callbacks.add(flow);
    try {
      const finish = async () => {
        requireInvite(flow.did);
        if (flow.mode !== 'login' && (browser?.id !== flow.browser_id || browser.did !== flow.did)) {
          throw new Error('The browser session changed during authorization.');
        }
        const { did, credential } = await oauth.callback(flow.id, params);
        requireInvite(flow.did);
        if (flow.cancelled || (flow.mode !== 'login' && !store.browserActive(browser))) throw new Error('Session revoked.');
        if (did !== flow.did) throw new Error('The OAuth account did not match the invited account.');
        if (flow.mode !== 'login') {
          await oauth.acceptGrant(did, credential, flow.mode);
          const { state, save } = store.accounts.load(did, { includePreviews: true, includeEntries: false });
          for (const preview of Object.values(state.previews)) {
            if (preview.suspended === 'authorization') {
              delete preview.suspended;
              delete preview.error;
            }
          }
          save();
          redirect(response, '/?auth=connected', [expiredFlow]);
        } else {
          if (credential?.tokenSet?.scope !== 'atproto') throw new Error('Expected identity-only authorization.');
          if (!store.accounts.config(did)) await initialize(did);
          requireInvite(did);
          if (flow.cancelled) throw new Error('Session revoked.');
          const session = store.startBrowser(did, browserLabel(agent));
          store.endBrowser(requestCookies.get(browserCookie));
          events.revoke(browser);
          redirect(response, '/', [expiredFlow, cookie(browserCookie, session, sessionSeconds)]);
        }
      };
      // An existing account's identity-only sign-in does not modify its policy,
      // grant or repository. Let a new browser monitor an ongoing check.
      if (flow.mode === 'login' && store.accounts.config(flow.did)) await finish();
      else await withAccount(flow.did, finish);
    } catch {
      redirect(response, '/?auth=failed', [expiredFlow]);
    } finally {
      callbacks.delete(flow);
      store.endFlow(value);
    }
  }

  return {
    async web(request, response) {
      responseHeaders(response);
      response.setHeader('Strict-Transport-Security', 'max-age=31536000');
      try {
        if (request.headers.host?.toLowerCase() !== new URL(origin).host || !request.url?.startsWith('/')) {
          throw new RequestError(403, 'Use the configured dashboard address.');
        }
        const url = new URL(request.url, origin);
        if (url.origin !== origin) throw new RequestError(403, 'Use the configured dashboard address.');
        const method = request.method;
        const path = url.pathname;
        if (method === 'POST' && path === '/api/extension/redeem') {
          const { code } = await bodyOf(request);
          const result = store.redeemExtension(code);
          if (!result) throw new RequestError(401, 'Pairing code expired, invalid or already used.');
          return send(response, 200, result);
        }
        if (method === 'POST' && path === '/api/extension/command') {
          const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
          if (!store.extension(token)) throw new RequestError(401, 'Pair this browser with the dashboard again.');
          const body = await bodyOf(request);
          return send(response, 200, await extensionRequest({ store, operate, findAccount, token, body }));
        }
        if (method === 'POST' && path === '/api/submissions') {
          const value = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
          if (!store.submissionScope(value)) throw new RequestError(401, 'A valid submission token is required.');
          const body = await bodyOf(request);
          const scope = store.submissionScope(value);
          if (!scope) throw new RequestError(401, 'A valid submission token is required.');
          const args = scope.list ? ['submit', '-', scope.list] : ['submit', '-'];
          return send(response, 200, (await operate(scope.did, args, body, { allowedActions: scope.actions }))[0]);
        }
        const clientCookies = cookies(request);
        const browser = store.browser(clientCookies.get(browserCookie));
        if (method === 'GET') {
          const archive = path.match(/^\/api\/extension\/(firefox|chromium)\.zip$/);
          if (browser && archive) {
            const bytes = await extensionArchive(origin, archive[1]);
            response.writeHead(200, { 'Content-Type': 'application/zip',
              'Content-Disposition': 'attachment; filename="automod-' + archive[1] + '.zip"' });
            return response.end(bytes);
          }
          if (path === '/oauth/client.json') return send(response, 200, oauth.metadata);
          if (path === '/oauth/jwks.json') return send(response, 200, oauth.jwks);
          if (path === '/oauth/callback') return await finishFlow(clientCookies, browser, url.searchParams, response, request.headers['user-agent']);
          if (path === '/') return await serveAsset(response, browser ? '/' : '/login.html');
          if (path === '/style.css' || path === '/login.js' || (browser && ['/app.js', '/operations.js', '/badges.js', '/badges.css'].includes(path))) {
            return await serveAsset(response, path);
          }
          if (path === '/api/events' && browser) return events.subscribe(browser, response);
          if (path === '/api/progress' && browser) {
            return send(response, 200, (await operate(browser.did, ['progress']))[0]);
          }
          if (path === '/api/sessions' && browser) return send(response, 200, sessions(browser.did, ['sessions', 'list'], browser));
          if (path === '/api/session' && browser) {
            return send(response, 200, { hosted: true, account: browser.did, authorized: await oauth.hasGrant(browser.did), ...await muteAccess(browser.did) });
          }
          if (path === '/api/submission-token' && browser) {
            const list = url.searchParams.get('list');
            const args = list === null ? ['submission-token', 'status'] : ['submission-token', 'status', list];
            return send(response, 200, (await operate(browser.did, args))[0]);
          }
        }
        let body;
        if (method === 'POST') {
          if (request.headers.origin !== origin || request.headers['x-automod-request'] !== '1') {
            throw new RequestError(403, 'Dashboard writes require a same-origin request.');
          }
          body = await bodyOf(request);
          if (path === '/auth/login') {
            return send(response, 200, await beginLogin(response, body.account, clientCookies.get(flowCookie)));
          }
        }
        if (!browser || !store.browserActive(browser)) throw new RequestError(401, 'Sign in with Bluesky first.');
        if (method === 'POST' && path === '/api/sessions') {
          const args = ['sessions', body.action];
          if (body.id !== undefined) args.push(body.id);
          const result = sessions(browser.did, args, browser);
          if (result.signedOut) response.setHeader('Set-Cookie', [cookie(browserCookie, '', 0), cookie(flowCookie, '', 0)]);
          return send(response, 200, result);
        }
        if (method === 'POST' && path === '/api/apply/start') {
          return send(response, 202, await startApply(browser.did));
        }
        if (method === 'POST' && path === '/api/extension/devices') {
          const args = ['extension', body.action];
          if (body.action === 'pair') args.push(body.scope, body.label);
          if (body.action === 'revoke') args.push(body.id);
          return send(response, 200, deviceCommand(store, browser.did, args));
        }
        if (method === 'POST' && path === '/api/submission-token') {
          if (!['rotate', 'revoke'].includes(body.action)) throw new RequestError(400, 'Choose rotate or revoke.');
          const args = ['submission-token', body.action];
          if (body.list !== undefined) args.push(body.list);
          if (body.actions !== undefined) {
            if (body.action !== 'rotate' || !Array.isArray(body.actions) || !body.actions.every(item => actions.includes(item))) {
              throw new RequestError(400, 'Choose valid actions for this token.');
            }
            args.push('--actions', body.actions.join(','));
          }
          return send(response, 200, (await operate(browser.did, args))[0]);
        }
        if (method === 'POST' && path === '/auth/grant') {
          return send(response, 200, await startFlow(response, browser.did, body.mutes === true ? 'moderate' : 'grant', browser.id, clientCookies.get(flowCookie)));
        }
        if (method === 'POST' && path === '/auth/logout') {
          store.endBrowser(clientCookies.get(browserCookie));
          events.revoke(browser);
          store.endFlow(clientCookies.get(flowCookie));
          response.setHeader('Set-Cookie', [cookie(browserCookie, '', 0), cookie(flowCookie, '', 0)]);
          return send(response, 200, { signedOut: true });
        }
        if (method === 'POST' && path === '/auth/disconnect') {
          return send(response, 200, (await operate(browser.did, ['disconnect']))[0]);
        }
        const result = await api((args, input) => operate(browser.did, args, input), method, url, body);
        return send(response, 200, result);
      } catch (error) {
        if (!response.destroyed && !response.headersSent) {
          send(response, error.status ?? 500, { error: error.status ? error.message : 'Dashboard request failed.' });
        }
      }
    },
    async admin({ did, args, draft }) {
      if (did === 'keys' && Array.isArray(args)) return [await oauth.signingKeys(args)];
      if (typeof did !== 'string' || did.length > 2048 || !didPattern.test(did)) {
        throw new RequestError(400, 'Enter a valid account DID.');
      }
      if (args?.length === 1 && args[0] === 'invite') {
        store.invite(did);
        return [{ invited: did }];
      }
      if (args?.length === 1 && args[0] === 'uninvite') {
        await stopWorker(did);
        return withAccount(did, async () => {
          const credential = store.uninvite(did);
          return [{ uninvited: did, ...await revokeGrant(did, credential) }];
        });
      }
      if (Array.isArray(args) && args.length === 2 && args[0] === 'apply' && args[1] === '--background') {
        return [await startApply(did)];
      }
      if (Array.isArray(args) && args[0] === 'sessions') return [sessions(did, args)];
      if (!validRemoteArgs(args, draft)) throw new RequestError(400, 'Unsupported hosted command.');
      if (args[0] === 'extension') {
        requireInvite(did);
        return [deviceCommand(store, did, args)];
      }
      return operate(did, args, draft);
    },
    closeEvents: events.close,
    async drain() { await Promise.all(background); },
    async recover() {
      const due = store.accounts.dueAccounts();
      let cursor = 0;
      // Passes may overlap when a large job outlives the recovery timer.
      async function recoverNext() {
        while (cursor < due.length && activeRecoveries < maxChecks) {
          const did = due[cursor++];
          if (running.has(did) || workers.has(did) || !store.admitted(did)) continue;
          activeRecoveries++;
          try {
            if (!await oauth.hasGrant(did) || running.has(did) || workers.has(did)) continue;
            await startWorker(did, 'recover');
          } finally {
            activeRecoveries--;
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(maxChecks, due.length) }, recoverNext));
    },
    async tick(interval = 0, scheduledAt = Date.now()) {
      latestTick = Math.max(latestTick, scheduledAt);
      store.prune();
      store.accounts.expirePreviews();
      const accounts = store.enabled();
      const enabled = new Set(accounts);
      for (const did of nextCheck.keys()) if (!enabled.has(did)) nextCheck.delete(did);
      const due = did => (nextCheck.get(did) ?? 0) <= scheduledAt;
      const pending = accounts.filter(due).sort((a, b) => (nextCheck.get(a) ?? 0) - (nextCheck.get(b) ?? 0));
      let cursor = 0;
      async function check() {
        while (cursor < pending.length && activeChecks < maxChecks) {
          const did = pending[cursor++];
          if (running.has(did) || workers.has(did) || !due(did) || !store.admitted(did)) continue;
          if (store.accounts.load(did, { includeEntries: false }).state.paused) continue;
          nextCheck.set(did, latestTick + interval);
          activeChecks++;
          try {
            await startWorker(did, 'tick');
          } finally {
            activeChecks--;
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(maxChecks, pending.length) }, check));
    },
  };
}
