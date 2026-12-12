// Races between tabs, Clear all, and in-flight validate/refresh calls.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AuthRequiredError, createAuth } from '../js/auth.js';
import { KEYS, PREFIX, createStorage } from '../js/storage.js';
import { MemoryStorage, deferred, fakeFetch, flush } from './helpers.js';

const SESSION = {
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  expiresAt: 1_000_000 + 3_600_000,
  scopes: ['user:read:follows'],
  userId: '42',
  login: 'viewer',
};

const TOKENS_2 = { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 14000 };

/** One "tab": its own auth instance over a storage backend that may be shared with other tabs. */
function tab({ backend = new MemoryStorage(), handler = () => ({}), locks = null, events = new EventTarget(), revokeTimeoutMs } = {}) {
  const storage = createStorage(() => backend);
  const fetch = fakeFetch(handler);
  const ended = [];
  const auth = createAuth({
    storage,
    fetch,
    now: () => 1_000_000,
    onSessionEnded: (e) => ended.push(e),
    locks,
    events,
    revokeTimeoutMs,
  });
  return { auth, storage, backend, fetch, ended, events };
}

/** A navigator.locks stand-in: an exclusive FIFO lock per name, shared by every tab given it. */
function fakeLocks() {
  const tails = new Map();
  return {
    requested: [],
    request(name, callback) {
      this.requested.push(name);
      const prev = tails.get(name) ?? Promise.resolve();
      const run = prev.then(() => callback());
      tails.set(name, run.catch(() => {}));
      return run;
    },
  };
}

test('a validate result that lands after Clear all does not recreate the session', async () => {
  const gate = deferred();
  const { auth, storage } = tab({
    handler: async (url) => {
      if (url.endsWith('/validate')) {
        await gate.promise;
        return { body: { login: 'viewer', user_id: '42', scopes: ['user:read:follows'], expires_in: 5000 } };
      }
      return { status: 200 };
    },
  });
  storage.set(KEYS.auth, SESSION);

  const validating = auth.validate();
  await flush();
  await auth.clearAll();
  gate.resolve();
  await assert.rejects(validating, AuthRequiredError);
  assert.equal(storage.get(KEYS.auth), null);
  assert.deepEqual(storage.keys(), []);
});

test('a refresh result that lands after Clear all is dropped', async () => {
  const gate = deferred();
  const { auth, storage, ended } = tab({
    handler: async (url) => {
      if (url.endsWith('/token')) {
        await gate.promise;
        return { body: TOKENS_2 };
      }
      return { status: 200 };
    },
  });
  storage.set(KEYS.auth, SESSION);

  const refreshing = auth.refresh();
  await flush();
  await auth.clearAll();
  gate.resolve();
  await assert.rejects(refreshing, AuthRequiredError);
  assert.equal(storage.get(KEYS.auth), null);
  assert.equal(ended.length, 0, 'Clear all is not reported as a session ending');
});

test('a tab whose refresh token was rotated by another tab adopts the new session', async () => {
  const backend = new MemoryStorage();
  const aDone = deferred();
  const a = tab({ backend, handler: () => ({ body: TOKENS_2 }) });
  const b = tab({
    backend,
    handler: async () => {
      await aDone.promise;
      return { status: 400, body: { status: 400, message: 'Invalid refresh token' } };
    },
  });
  a.storage.set(KEYS.auth, SESSION);

  const bRefresh = b.auth.refresh();
  await flush();
  const aSession = await a.auth.refresh();
  aDone.resolve();
  const bSession = await bRefresh;

  assert.equal(aSession.refreshToken, 'refresh-2');
  assert.equal(bSession.refreshToken, 'refresh-2');
  assert.equal(a.auth.getSession().refreshToken, 'refresh-2');
  assert.equal(b.ended.length, 0);
});

test('with navigator.locks, two tabs share one refresh', async () => {
  const backend = new MemoryStorage();
  const locks = fakeLocks();
  let calls = 0;
  const handler = () => {
    calls += 1;
    return calls === 1 ? { body: TOKENS_2 } : { status: 400 };
  };
  const a = tab({ backend, locks, handler });
  const b = tab({ backend, locks, handler });
  a.storage.set(KEYS.auth, SESSION);

  const [sa, sb] = await Promise.all([a.auth.refresh(), b.auth.refresh()]);
  assert.equal(calls, 1);
  assert.equal(sa.accessToken, 'access-2');
  assert.equal(sb.accessToken, 'access-2');
  assert.deepEqual(locks.requested, ['inksweep:refresh', 'inksweep:refresh']);
});

test('a 5xx or 429 from the token endpoint keeps the session and is retryable', async () => {
  for (const status of [500, 503, 429]) {
    const { auth, storage, ended } = tab({ handler: () => ({ status }) });
    storage.set(KEYS.auth, SESSION);
    await assert.rejects(auth.refresh(), (err) => {
      assert.ok(!(err instanceof AuthRequiredError), `HTTP ${status} should not end the session`);
      return true;
    });
    assert.equal(storage.get(KEYS.auth).refreshToken, 'refresh-1');
    assert.equal(ended.length, 0);
  }
});

test('a 401 from the token endpoint ends the session', async () => {
  const { auth, storage, ended } = tab({ handler: () => ({ status: 401 }) });
  storage.set(KEYS.auth, SESSION);
  await assert.rejects(auth.refresh(), AuthRequiredError);
  assert.equal(storage.get(KEYS.auth), null);
  assert.equal(ended.length, 1);
});

test('getAccessToken with the session gone fires onSessionEnded once', async () => {
  const { auth, storage, ended } = tab();
  storage.set(KEYS.auth, SESSION);
  assert.equal(await auth.getAccessToken(), 'access-1');
  storage.remove(KEYS.auth);
  await assert.rejects(auth.getAccessToken(), AuthRequiredError);
  await assert.rejects(auth.getAccessToken(), AuthRequiredError);
  assert.equal(ended.length, 1);
});

test('endSession clears the session and fires onSessionEnded once', () => {
  const { auth, storage, ended } = tab();
  storage.set(KEYS.auth, SESSION);
  auth.getSession();
  assert.ok(auth.endSession() instanceof AuthRequiredError);
  auth.endSession();
  assert.equal(storage.get(KEYS.auth), null);
  assert.equal(ended.length, 1);
});

test('Clear all or sign-out in another tab ends this tab\'s session', () => {
  const { auth, storage, ended, events } = tab();
  storage.set(KEYS.auth, SESSION);
  auth.getSession();

  // Another tab writing a refreshed session is not a sign-out.
  events.dispatchEvent(Object.assign(new Event('storage'), { key: PREFIX + KEYS.auth, newValue: '{}' }));
  events.dispatchEvent(Object.assign(new Event('storage'), { key: PREFIX + KEYS.queue, newValue: null }));
  assert.equal(ended.length, 0);

  storage.remove(KEYS.auth);
  events.dispatchEvent(Object.assign(new Event('storage'), { key: PREFIX + KEYS.auth, newValue: null }));
  assert.equal(ended.length, 1);
  assert.match(ended[0].message, /another tab/);
});

test('a hung revoke times out and Clear all still clears local data', async () => {
  const { auth, storage } = tab({
    revokeTimeoutMs: 20,
    handler: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      }),
  });
  storage.set(KEYS.auth, SESSION);
  storage.set(KEYS.history, [1]);
  assert.deepEqual(await auth.clearAll(), { revoked: false });
  assert.deepEqual(storage.keys(), []);
});
