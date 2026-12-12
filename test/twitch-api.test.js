import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AuthRequiredError } from '../js/auth.js';
import { HelixError, buildUrl, chunk, createHelixClient } from '../js/twitch-api.js';
import { deferred, fakeFetch, virtualClock } from './helpers.js';

function fakeAuth() {
  const auth = {
    token: 't1',
    refreshes: 0,
    async getAccessToken() {
      return auth.token;
    },
    async refresh() {
      auth.refreshes += 1;
      auth.token = `t${auth.refreshes + 1}`;
      return { accessToken: auth.token };
    },
  };
  return auth;
}

function client(handler, clock = virtualClock()) {
  const auth = fakeAuth();
  const fetch = fakeFetch(handler);
  const api = createHelixClient({ auth, clientId: 'cid', fetch, sleep: clock.sleep, now: clock.now });
  return { api, auth, fetch, clock };
}

test('chunk splits into groups of 100 by default', () => {
  const ids = Array.from({ length: 250 }, (_, i) => String(i));
  assert.deepEqual(chunk(ids).map((c) => c.length), [100, 100, 50]);
  assert.deepEqual(chunk([], 100), []);
});

test('buildUrl repeats array params and skips empty ones', () => {
  const url = buildUrl('https://api.twitch.tv/helix', '/users', { id: ['1', '2'], login: undefined, first: 1 });
  assert.equal(url, 'https://api.twitch.tv/helix/users?id=1&id=2&first=1');
});

test('get sends Client-Id and Bearer headers', async () => {
  const { api, fetch } = client(() => ({ body: { data: [{ id: '1' }] } }));
  const body = await api.get('/users');
  assert.deepEqual(body.data, [{ id: '1' }]);
  assert.deepEqual(fetch.calls[0].init.headers, { 'Client-Id': 'cid', Authorization: 'Bearer t1' });
});

test('a 401 refreshes once and retries with the new token', async () => {
  const { api, auth, fetch } = client((_url, init) =>
    init.headers.Authorization === 'Bearer t1' ? { status: 401 } : { body: { data: [] } },
  );
  await api.get('/users');
  assert.equal(auth.refreshes, 1);
  assert.equal(fetch.calls[1].init.headers.Authorization, 'Bearer t2');
});

test('a second 401 becomes AuthRequiredError', async () => {
  const { api, auth } = client(() => ({ status: 401 }));
  await assert.rejects(api.get('/users'), AuthRequiredError);
  assert.equal(auth.refreshes, 1);
});

test('other errors become HelixError with the status and message', async () => {
  const { api } = client(() => ({ status: 400, body: { message: 'Missing user_id' } }));
  await assert.rejects(api.get('/channels/followed'), (err) => {
    assert.ok(err instanceof HelixError);
    assert.equal(err.status, 400);
    assert.match(err.message, /Missing user_id/);
    return true;
  });
});

test('a 429 waits until Ratelimit-Reset, then retries', async () => {
  const clock = virtualClock(1_000_000);
  const resetSec = 1_000_000 / 1000 + 20;
  const { api, fetch } = client(
    (_url, _init, n) =>
      n === 1
        ? { status: 429, headers: { 'Ratelimit-Remaining': '0', 'Ratelimit-Reset': String(resetSec) } }
        : { body: { data: ['ok'] } },
    clock,
  );
  const body = await api.get('/videos');
  assert.deepEqual(body.data, ['ok']);
  assert.equal(fetch.calls.length, 2);
  assert.ok(clock.time >= resetSec * 1000, 'waited for the reset');
});

test('a low Ratelimit-Remaining pauses the next request until reset', async () => {
  const clock = virtualClock(1_000_000);
  const resetSec = 1_000_000 / 1000 + 30;
  const { api, fetch, clock: c } = client(
    () => ({ body: { data: [] }, headers: { 'Ratelimit-Limit': '800', 'Ratelimit-Remaining': '2', 'Ratelimit-Reset': String(resetSec) } }),
    clock,
  );
  await api.get('/videos');
  assert.deepEqual(c.sleeps, []);
  assert.equal(api.rateLimit.remaining, 2);
  await api.get('/videos');
  assert.equal(fetch.calls.length, 2);
  assert.equal(c.sleeps.length, 1);
  assert.ok(c.time >= resetSec * 1000);
});

test('getAll follows the cursor and uses first=100', async () => {
  const pages = {
    '': { data: [1, 2], pagination: { cursor: 'c1' } },
    c1: { data: [3], pagination: { cursor: 'c2' } },
    c2: { data: [4], pagination: {} },
  };
  const { api, fetch } = client((url) => ({ body: pages[new URL(url).searchParams.get('after') ?? ''] }));
  const all = await api.getAll('/channels/followed', { user_id: '42' });
  assert.deepEqual(all, [1, 2, 3, 4]);
  assert.equal(fetch.calls.length, 3);
  const first = new URL(fetch.calls[0].url).searchParams;
  assert.equal(first.get('first'), '100');
  assert.equal(first.get('user_id'), '42');
  assert.equal(first.has('after'), false);
  assert.equal(new URL(fetch.calls[2].url).searchParams.get('after'), 'c2');
});

test('pages honours a caller-supplied first', async () => {
  const { api, fetch } = client(() => ({ body: { data: [], pagination: {} } }));
  for await (const page of api.pages('/videos', { user_id: '1', first: 1 })) {
    assert.deepEqual(page, []);
  }
  assert.equal(new URL(fetch.calls[0].url).searchParams.get('first'), '1');
});

test('a second 401 ends the session through auth.endSession', async () => {
  const { api, auth } = client(() => ({ status: 401 }));
  let ended = 0;
  auth.endSession = () => {
    ended += 1;
    return new AuthRequiredError();
  };
  await assert.rejects(api.get('/users'), AuthRequiredError);
  assert.equal(ended, 1);
});

test('a 401 after another request already refreshed retries with the stored token', async () => {
  const gate = deferred();
  const { api, auth, fetch } = client(async (_url, init, n) => {
    if (n === 2) await gate.promise;
    return init.headers.Authorization === 'Bearer t1' ? { status: 401 } : { body: { data: [] } };
  });
  const first = api.get('/users');
  const second = api.get('/users');
  await first;
  gate.resolve();
  await second;
  assert.equal(auth.refreshes, 1);
  assert.equal(fetch.calls.at(-1).init.headers.Authorization, 'Bearer t2');
});

test('put and del send their method and resolve to null on 204', async () => {
  const { api, fetch } = client(() => ({ status: 204 }));
  assert.equal(await api.put('/users/blocks', { target_user_id: '7' }), null);
  assert.equal(await api.del('/users/blocks', { target_user_id: '7' }), null);
  assert.deepEqual(fetch.calls.map((c) => c.init.method), ['PUT', 'DELETE']);
  assert.equal(fetch.calls[0].url, 'https://api.twitch.tv/helix/users/blocks?target_user_id=7');
});
