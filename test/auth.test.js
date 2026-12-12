import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  AuthRequiredError,
  buildAuthorizeUrl,
  createAuth,
  parseRedirect,
  statesMatch,
  stripOAuthParams,
} from '../js/auth.js';
import { CLIENT_ID } from '../js/config.js';
import { KEYS } from '../js/storage.js';
import { fakeFetch, memoryAppStorage } from './helpers.js';

const ORIGIN = 'http://localhost:8080';

function fakeLocation(href) {
  const loc = {
    href,
    origin: new URL(href).origin,
    assigned: null,
    assign(url) {
      loc.assigned = url;
    },
  };
  return loc;
}

function fakeHistory(location) {
  return {
    replaced: [],
    replaceState(_data, _unused, url) {
      this.replaced.push(url);
      location.href = new URL(url, location.origin).toString();
    },
  };
}

function setup({ href = `${ORIGIN}/`, handler = () => ({}), now = () => 1_000_000 } = {}) {
  const { storage } = memoryAppStorage();
  const location = fakeLocation(href);
  const history = fakeHistory(location);
  const fetch = fakeFetch(handler);
  const ended = [];
  const auth = createAuth({ storage, fetch, location, history, now, onSessionEnded: (e) => ended.push(e) });
  return { auth, storage, location, history, fetch, ended };
}

function formOf(call) {
  return Object.fromEntries(new URLSearchParams(call.init.body));
}

const SESSION = {
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  expiresAt: 1_000_000 + 3_600_000,
  scopes: ['user:read:follows'],
  userId: '42',
  login: 'viewer',
};

test('authorize URL carries PKCE S256, state, and only user:read:follows', () => {
  const url = new URL(
    buildAuthorizeUrl({
      clientId: CLIENT_ID,
      redirectUri: `${ORIGIN}/`,
      state: 'st',
      challenge: 'ch',
      scopes: ['user:read:follows'],
    }),
  );
  assert.equal(url.origin + url.pathname, 'https://id.twitch.tv/oauth2/authorize');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: 'http://localhost:8080/',
    scope: 'user:read:follows',
    state: 'st',
    code_challenge: 'ch',
    code_challenge_method: 'S256',
  });
});

test('beginSignIn stores verifier and state, then navigates with a matching challenge', async () => {
  const { auth, storage, location } = setup();
  await auth.beginSignIn();
  const pending = storage.get(KEYS.pkce);
  const url = new URL(location.assigned);
  assert.equal(url.searchParams.get('state'), pending.state);
  assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:8080/');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(pending.verifier.length >= 43);
});

test('parseRedirect and stripOAuthParams', () => {
  assert.equal(parseRedirect(`${ORIGIN}/`), null);
  assert.deepEqual(parseRedirect(`${ORIGIN}/?code=c&scope=user%3Aread%3Afollows&state=s`), {
    code: 'c',
    state: 's',
    error: null,
    errorDescription: null,
  });
  assert.equal(parseRedirect(`${ORIGIN}/?error=access_denied&state=s`).error, 'access_denied');
  assert.equal(stripOAuthParams(`${ORIGIN}/?code=c&state=s&scope=x&keep=1#h`), '/?keep=1#h');
  assert.equal(stripOAuthParams(`${ORIGIN}/?code=c&state=s`), '/');
});

test('statesMatch requires equal non-empty strings', () => {
  assert.equal(statesMatch('abc', 'abc'), true);
  assert.equal(statesMatch('abc', 'abd'), false);
  assert.equal(statesMatch('abc', 'ab'), false);
  assert.equal(statesMatch('', ''), false);
  assert.equal(statesMatch(undefined, undefined), false);
  assert.equal(statesMatch('abc', null), false);
});

test('completeSignIn exchanges the code, saves tokens, and cleans the URL', async () => {
  const { auth, storage, history, fetch } = setup({
    href: `${ORIGIN}/?code=thecode&scope=user%3Aread%3Afollows&state=good`,
    handler: () => ({
      body: { access_token: 'a', refresh_token: 'r', expires_in: 14000, scope: ['user:read:follows'], token_type: 'bearer' },
    }),
  });
  storage.set(KEYS.pkce, { verifier: 'v'.repeat(43), state: 'good', createdAt: 1_000_000 });

  assert.equal(await auth.completeSignIn(), true);
  assert.deepEqual(history.replaced, ['/']);
  assert.equal(storage.get(KEYS.pkce), null);
  assert.equal(fetch.calls[0].url, 'https://id.twitch.tv/oauth2/token');
  assert.deepEqual(formOf(fetch.calls[0]), {
    client_id: CLIENT_ID,
    code: 'thecode',
    code_verifier: 'v'.repeat(43),
    grant_type: 'authorization_code',
    redirect_uri: 'http://localhost:8080/',
  });
  assert.ok(!('client_secret' in formOf(fetch.calls[0])));
  const session = auth.getSession();
  assert.equal(session.accessToken, 'a');
  assert.equal(session.refreshToken, 'r');
  assert.equal(session.expiresAt, 1_000_000 + 14_000_000);
});

test('completeSignIn rejects a state mismatch without calling Twitch', async () => {
  const { auth, storage, history, fetch } = setup({ href: `${ORIGIN}/?code=c&state=evil` });
  storage.set(KEYS.pkce, { verifier: 'v', state: 'good', createdAt: 1_000_000 });
  await assert.rejects(auth.completeSignIn(), /state mismatch/);
  assert.equal(fetch.calls.length, 0);
  assert.equal(auth.getSession(), null);
  assert.deepEqual(history.replaced, ['/']);
});

test('completeSignIn rejects when no sign-in was started', async () => {
  const { auth, fetch } = setup({ href: `${ORIGIN}/?code=c&state=s` });
  await assert.rejects(auth.completeSignIn(), /expired/);
  assert.equal(fetch.calls.length, 0);
});

test('completeSignIn reports a denied consent', async () => {
  const { auth, storage } = setup({ href: `${ORIGIN}/?error=access_denied&error_description=denied&state=s` });
  storage.set(KEYS.pkce, { verifier: 'v', state: 's', createdAt: 1_000_000 });
  await assert.rejects(auth.completeSignIn(), /cancelled/);
});

test('completeSignIn is a no-op on a plain page load', async () => {
  const { auth, history } = setup();
  assert.equal(await auth.completeSignIn(), false);
  assert.deepEqual(history.replaced, []);
});

test('refresh saves the new single-use refresh token and is single-flight', async () => {
  const { auth, storage, fetch } = setup({
    handler: () => ({ body: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 14000, scope: ['user:read:follows'] } }),
  });
  storage.set(KEYS.auth, SESSION);

  const [a, b] = await Promise.all([auth.refresh(), auth.refresh()]);
  assert.equal(fetch.calls.length, 1);
  assert.equal(a, b);
  assert.deepEqual(formOf(fetch.calls[0]), {
    client_id: CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: 'refresh-1',
  });
  const saved = auth.getSession();
  assert.equal(saved.accessToken, 'access-2');
  assert.equal(saved.refreshToken, 'refresh-2');
  assert.equal(saved.userId, '42');
});

test('a failed refresh drops the session and asks for a fresh sign-in', async () => {
  const { auth, storage, ended } = setup({ handler: () => ({ status: 400, body: { message: 'Invalid refresh token' } }) });
  storage.set(KEYS.auth, SESSION);
  await assert.rejects(auth.refresh(), AuthRequiredError);
  assert.equal(auth.getSession(), null);
  assert.equal(ended.length, 1);
});

test('getAccessToken refreshes an expired token first', async () => {
  const { auth, storage, fetch } = setup({
    handler: () => ({ body: { access_token: 'fresh', refresh_token: 'r2', expires_in: 14000 } }),
  });
  storage.set(KEYS.auth, { ...SESSION, expiresAt: 1_000_000 });
  assert.equal(await auth.getAccessToken(), 'fresh');
  assert.equal(fetch.calls.length, 1);
});

test('validate sends an OAuth header and records the user', async () => {
  const { auth, storage, fetch } = setup({
    handler: () => ({ body: { client_id: CLIENT_ID, login: 'viewer2', user_id: '43', scopes: ['user:read:follows'], expires_in: 5000 } }),
  });
  storage.set(KEYS.auth, SESSION);
  const info = await auth.validate();
  assert.equal(fetch.calls[0].url, 'https://id.twitch.tv/oauth2/validate');
  assert.equal(fetch.calls[0].init.headers.Authorization, 'OAuth access-1');
  assert.equal(info.userId, '43');
  assert.equal(auth.getSession().login, 'viewer2');
  assert.equal(auth.getSession().expiresAt, 1_000_000 + 5_000_000);
});

test('validate refreshes once on 401, then gives up when still invalid', async () => {
  const { auth, storage, fetch, ended } = setup({
    handler: (url) =>
      url.endsWith('/token')
        ? { body: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 14000 } }
        : { status: 401, body: { status: 401, message: 'invalid access token' } },
  });
  storage.set(KEYS.auth, SESSION);
  await assert.rejects(auth.validate(), AuthRequiredError);
  assert.deepEqual(
    fetch.calls.map((c) => new URL(c.url).pathname),
    ['/oauth2/validate', '/oauth2/token', '/oauth2/validate'],
  );
  assert.equal(auth.getSession(), null);
  assert.equal(ended.length, 1);
});

test('validate keeps the session when Twitch is unreachable', async () => {
  const { auth, storage } = setup({
    handler: () => {
      throw new TypeError('Failed to fetch');
    },
  });
  storage.set(KEYS.auth, SESSION);
  assert.equal(await auth.validate(), null);
  assert.notEqual(auth.getSession(), null);
});

test('clearAll revokes the token then removes every app key', async () => {
  const { auth, storage, fetch } = setup({ handler: () => ({ status: 200 }) });
  storage.set(KEYS.auth, SESSION);
  storage.set(KEYS.history, [1]);
  storage.set(KEYS.queue, { current: 0 });

  assert.deepEqual(await auth.clearAll(), { revoked: true });
  assert.equal(fetch.calls[0].url, 'https://id.twitch.tv/oauth2/revoke');
  assert.deepEqual(formOf(fetch.calls[0]), { client_id: CLIENT_ID, token: 'access-1' });
  assert.deepEqual(storage.keys(), []);
});

test('clearAll still clears local data when the revoke fails', async () => {
  const { auth, storage } = setup({
    handler: () => {
      throw new TypeError('Failed to fetch');
    },
  });
  storage.set(KEYS.auth, SESSION);
  storage.set(KEYS.history, [1]);
  assert.deepEqual(await auth.clearAll(), { revoked: false });
  assert.deepEqual(storage.keys(), []);
});

test('a normal sign-in never asks for block permission; blocksFor does and is remembered', async () => {
  const { auth, location } = setup();
  await auth.beginSignIn();
  assert.equal(new URL(location.assigned).searchParams.get('scope'), 'user:read:follows');
  assert.equal(auth.pendingBlocksFor(), null);
  await auth.beginSignIn({ blocksFor: 'history' });
  assert.equal(new URL(location.assigned).searchParams.get('scope'), 'user:read:follows user:manage:blocked_users');
  assert.equal(auth.pendingBlocksFor(), 'history');
});

test('canManageBlocks follows the granted scopes, and a refresh without scopes keeps them', async () => {
  const { auth, storage } = setup({
    handler: () => ({ body: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 14000 } }),
  });
  assert.equal(auth.canManageBlocks(), false);
  storage.set(KEYS.auth, SESSION);
  assert.equal(auth.canManageBlocks(), false);
  storage.set(KEYS.auth, { ...SESSION, scopes: ['user:read:follows', 'user:manage:blocked_users'] });
  await auth.refresh();
  assert.equal(auth.canManageBlocks(), true);
});

test('declining the block permission keeps the existing session', async () => {
  const { auth, storage } = setup({ href: `${ORIGIN}/?error=access_denied&state=s` });
  storage.set(KEYS.auth, SESSION);
  storage.set(KEYS.pkce, { verifier: 'v', state: 's', createdAt: 1_000_000, blocksFor: 'queue' });
  await assert.rejects(auth.completeSignIn(), /cancelled/);
  assert.equal(auth.getSession().accessToken, 'access-1');
});

test('dropBlockPermission revokes, then signs in read-only; it keeps the session when revoking fails', async () => {
  let status = 500;
  const { auth, storage, location, fetch } = setup({ handler: () => ({ status }) });
  storage.set(KEYS.auth, SESSION);
  await assert.rejects(auth.dropBlockPermission(), /could not be reached/);
  assert.notEqual(auth.getSession(), null);
  assert.equal(location.assigned, null);
  status = 200;
  await auth.dropBlockPermission();
  assert.equal(fetch.calls.at(-1).url, 'https://id.twitch.tv/oauth2/revoke');
  assert.equal(auth.getSession(), null);
  assert.equal(new URL(location.assigned).searchParams.get('scope'), 'user:read:follows');
});
