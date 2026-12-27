import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { api, bodyOf, RequestError, responseHeaders, send, serveAsset } from '../dashboard/http.mjs';
import { runCommand, writeJson } from '../commands.mjs';
import { didPattern, Pds, resolveAccount } from '../pds.mjs';
import { fileRuleActions, idPattern, validRuleArgs } from '../review.mjs';
import { SubmissionError } from '../submission.mjs';
import { accountDirectory, flowSeconds, privateDirectory, sessionSeconds } from './store.mjs';

const browserCookie = '__Host-automod';
const flowCookie = '__Host-automod-flow';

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
  if (command === 'submission-token') return args.length === 2 && ['status', 'rotate', 'revoke'].includes(argument);
  if (command === 'submit') return args.length === 2 && argument === '-' && !!draft;
  if (command === 'rules') {
    return validRuleArgs(args) && (!fileRuleActions.includes(argument) ||
      (input === '-' && draft && typeof draft === 'object' && !Array.isArray(draft)));
  }
  if (command === 'undo') return args.length === 2 && idPattern.test(argument);
  if (command === 'profiles') return args.length >= 2 && args.length <= 26 &&
    args.slice(1).every(did => did.length <= 2048 && didPattern.test(did));
  if (command === 'history') return args.length === 1 || (args.length === 2 && didPattern.test(argument));
  if (['keep', 'release', 'resume'].includes(command)) return args.length === 2 && didPattern.test(argument);
  if (['plan', 'apply'].includes(command)) return args.length === 1 || (args.length === 2 && argument === '--prune');
  return ['tick', 'pause', 'unpause', 'connection', 'disconnect'].includes(command) && args.length === 1;
}

export function createHostedApp({ origin, directory, store, oauth, findAccount = resolveAccount, run = runCommand }) {
  const running = new Set();
  let startingLogins = 0;

  async function withAccount(did, work) {
    if (running.has(did)) throw new RequestError(409, 'Another command is running for this account. Try again shortly.');
    running.add(did);
    try {
      return await work();
    } finally {
      running.delete(did);
    }
  }

  async function initialize(did) {
    const path = accountDirectory(directory, did);
    await privateDirectory(path);
    const config = join(path, 'rules.json');
    try {
      await access(config);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await writeJson(config, { accountDid: did, pds: await oauth.resolvePds(did), allow: [], rules: [] });
    }
  }

  function requireInvite(did) {
    if (!store.admitted(did)) throw new RequestError(403, 'This Bluesky account is not invited.');
  }

  async function revokeGrant(did, credential) {
    try {
      if (credential) await oauth.revokeGrant(did, credential);
      return { authorized: false, revocationConfirmed: true };
    } catch {
      return { authorized: false, revocationConfirmed: false };
    }
  }

  async function operate(did, args, draft) {
    return withAccount(did, async () => {
      requireInvite(did);
      if (args[0] === 'connection') return [{ authorized: await oauth.hasGrant(did) }];
      if (args[0] === 'disconnect') return [await revokeGrant(did, store.takeGrant(did))];
      const path = accountDirectory(directory, did);
      const config = join(path, 'rules.json');
      try {
        await access(config);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw new RequestError(409, 'Sign in with this account once before running commands.');
      }
      if (args[0] === 'submission-token') {
        if (args[1] === 'rotate') return [{ configured: true, token: store.rotateSubmissionToken(did) }];
        if (args[1] === 'revoke') store.revokeSubmissionToken(did);
        return [{ configured: store.hasSubmissionToken(did) }];
      }
      if (args[0] === 'submit' && !await oauth.hasGrant(did)) {
        throw new RequestError(403, 'Connect Bluesky block automation first.');
      }
      const result = [];
      try {
        await run(['--config', config, ...args], {
          stateDir: path,
          expectedAccount: did,
          emit: row => result.push(row),
          inputText: draft === undefined ? undefined : JSON.stringify(draft),
          makePds: config => new Pds(config, {
            readFetch: oauth.safeFetch,
            resolveOrigin: () => oauth.resolvePds(did),
            openOAuthSession: pdsOrigin => oauth.connect(did, pdsOrigin),
          }),
        });
      } catch (error) {
        if (error instanceof SubmissionError) throw new RequestError(error.status, error.message);
        throw new RequestError(error.message.startsWith('Rules have changed.') ? 409 : 422, error.message);
      }
      return result;
    });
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

  async function finishFlow(requestCookies, browser, params, response) {
    const value = requestCookies.get(flowCookie);
    const flow = store.claimFlow(value);
    const expiredFlow = cookie(flowCookie, '', 0);
    if (!flow) return redirect(response, '/?auth=failed', [expiredFlow]);
    try {
      await withAccount(flow.did, async () => {
        requireInvite(flow.did);
        if (flow.mode === 'grant' && (browser?.id !== flow.browser_id || browser.did !== flow.did)) {
          throw new Error('The browser session changed during authorization.');
        }
        const { did, credential } = await oauth.callback(flow.id, params);
        if (did !== flow.did) throw new Error('The OAuth account did not match the invited account.');
        if (flow.mode === 'grant') {
          await oauth.acceptGrant(did, credential);
          redirect(response, '/?auth=connected', [expiredFlow]);
        } else {
          if (credential?.tokenSet?.scope !== 'atproto') throw new Error('Expected identity-only authorization.');
          await initialize(did);
          const session = store.startBrowser(did);
          store.endBrowser(requestCookies.get(browserCookie));
          redirect(response, '/', [expiredFlow, cookie(browserCookie, session, sessionSeconds)]);
        }
      });
    } catch {
      redirect(response, '/?auth=failed', [expiredFlow]);
    } finally {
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
        if (method === 'POST' && path === '/api/submissions') {
          const value = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
          if (!store.submissionAccount(value)) throw new RequestError(401, 'A valid submission token is required.');
          const body = await bodyOf(request);
          const did = store.submissionAccount(value);
          if (!did) throw new RequestError(401, 'A valid submission token is required.');
          return send(response, 200, (await operate(did, ['submit', '-'], body))[0]);
        }
        const clientCookies = cookies(request);
        const browser = store.browser(clientCookies.get(browserCookie));
        if (method === 'GET') {
          if (path === '/oauth/client.json') return send(response, 200, oauth.metadata);
          if (path === '/oauth/jwks.json') return send(response, 200, oauth.jwks);
          if (path === '/oauth/callback') return await finishFlow(clientCookies, browser, url.searchParams, response);
          if (path === '/') return await serveAsset(response, browser ? '/' : '/login.html');
          if (path === '/style.css' || path === '/login.js' || (browser && path === '/app.js')) {
            return await serveAsset(response, path);
          }
          if (path === '/api/session' && browser) {
            return send(response, 200, { hosted: true, authorized: await oauth.hasGrant(browser.did) });
          }
          if (path === '/api/submission-token' && browser) {
            return send(response, 200, { configured: store.hasSubmissionToken(browser.did) });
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
        if (!browser) throw new RequestError(401, 'Sign in with Bluesky first.');
        if (method === 'POST' && path === '/api/submission-token') {
          if (!['rotate', 'revoke'].includes(body.action)) throw new RequestError(400, 'Choose rotate or revoke.');
          return send(response, 200, (await operate(browser.did, ['submission-token', body.action]))[0]);
        }
        if (method === 'POST' && path === '/auth/grant') {
          return send(response, 200, await startFlow(response, browser.did, 'grant', browser.id, clientCookies.get(flowCookie)));
        }
        if (method === 'POST' && path === '/auth/logout') {
          store.endBrowser(clientCookies.get(browserCookie));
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
      if (typeof did !== 'string' || did.length > 2048 || !didPattern.test(did)) {
        throw new RequestError(400, 'Enter a valid account DID.');
      }
      if (args?.length === 1 && args[0] === 'invite') {
        store.invite(did);
        return [{ invited: did }];
      }
      if (args?.length === 1 && args[0] === 'uninvite') {
        return withAccount(did, async () => {
          const credential = store.uninvite(did);
          return [{ uninvited: did, ...await revokeGrant(did, credential) }];
        });
      }
      if (!validRemoteArgs(args, draft)) throw new RequestError(400, 'Unsupported hosted command.');
      return operate(did, args, draft);
    },
    async tick() {
      store.prune();
      for (const did of store.enabled()) {
        try {
          await operate(did, ['tick']);
        } catch {
          // Failed runs are recorded in the account ledger by the command.
        }
      }
    },
  };
}
