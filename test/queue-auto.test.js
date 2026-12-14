import { test } from 'node:test';
import assert from 'node:assert/strict';

import { HelixError } from '../js/twitch-api.js';
import { CHECK_DELAYS_MS, autoUnfollow } from '../js/views/queue-auto.js';

/** A tiny Twitch: blocking removes the follow, unblocking does not restore it. */
function twitch({ followed = true, blocked = false, lag = 0, fail = {} } = {}) {
  const state = { followed, blocked, calls: [] };
  let checksLeft = lag;
  const step = (name, run) => async () => {
    state.calls.push(name);
    const failure = fail[name]?.shift();
    if (failure?.after) run();
    if (failure) throw failure.error;
    return run();
  };
  const api = {
    get: (path) =>
      path === '/users/blocks'
        ? step('list', () => ({ data: state.blocked ? [{ user_id: '7' }] : [] }))()
        : step('check', () => {
            const visible = state.followed || (state.blocked && checksLeft-- > 0);
            return { data: visible ? [{ broadcaster_id: '7' }] : [] };
          })(),
    put: step('block', () => {
      state.blocked = true;
      state.followed = false;
      return null;
    }),
    del: step('unblock', () => {
      state.blocked = false;
      return null;
    }),
  };
  return { state, api };
}

/** Runs one attempt, keeping the saved block on `channel` the way the queue does. */
async function run(channel, { state, api }) {
  let unfollowed = 0;
  const result = await autoUnfollow(channel, {
    api,
    userId: '42',
    sleep: async () => {},
    saveBlock: (block) => {
      state.calls.push(`save:${block}`);
      channel.block = block ?? undefined;
    },
    onUnfollowed: () => {
      unfollowed += 1;
    },
  });
  return { ...result, unfollowed };
}

const channel = (extra = {}) => ({ id: '7', login: 'seven', displayName: 'Seven', status: 'pending', ...extra });
const lost = () => new TypeError('Failed to fetch');

test('blocks, confirms the follow is gone, then unblocks, saving before each change', async () => {
  const t = twitch();
  assert.deepEqual(await run(channel(), t), { block: null, unfollowed: 1 });
  assert.deepEqual(t.state.calls, ['check', 'list', 'save:started', 'block', 'check', 'save:removed', 'unblock']);
  assert.equal(t.state.blocked, false);
});

test('keepBlocked leaves the channel blocked, even when they are no longer followed', async () => {
  for (const followed of [true, false]) {
    const t = twitch({ followed });
    assert.deepEqual(await run(channel({ keepBlocked: true }), t), { block: 'kept', unfollowed: 1 });
    assert.equal(t.state.blocked, true);
    assert.equal(t.state.calls.includes('unblock'), false);
  }
});

test('a channel the user had already blocked is never unblocked', async () => {
  const t = twitch({ blocked: true });
  assert.deepEqual(await run(channel(), t), { block: 'existing', unfollowed: 1 });
  assert.equal(t.state.blocked, true);
  assert.equal(t.state.calls.includes('unblock'), false);
});

test('a channel that is not followed any more is not blocked at all', async () => {
  const t = twitch({ followed: false });
  assert.deepEqual(await run(channel(), t), { block: null, unfollowed: 1 });
  assert.deepEqual(t.state.calls, ['check']);
});

test('waits while Twitch still lists the follow', async () => {
  const t = twitch({ lag: 2 });
  assert.equal((await run(channel(), t)).block, null);
  assert.equal(t.state.calls.filter((c) => c === 'check').length, 4);
});

test('undoes the block and fails when the follow never goes away', async () => {
  const t = twitch({ lag: CHECK_DELAYS_MS.length });
  const ch = channel();
  await assert.rejects(run(ch, t), /still shows you following Seven/);
  assert.equal(t.state.blocked, false);
  assert.equal(ch.block, undefined);
});

test('a failed unblock is finished by the next attempt without blocking again', async () => {
  const t = twitch({ fail: { unblock: [{ error: lost() }] } });
  const ch = channel();
  await assert.rejects(run(ch, t), /Failed to fetch/);
  assert.equal(ch.block, 'removed');
  t.state.calls.length = 0;
  assert.equal((await run(ch, t)).block, null);
  assert.deepEqual(t.state.calls, ['check', 'unblock']);
  assert.equal(t.state.blocked, false);
});

test('a block whose response was lost is still undone, not mistaken for the user\'s own', async () => {
  const t = twitch({ fail: { block: [{ error: lost(), after: true }] } });
  const ch = channel();
  await assert.rejects(run(ch, t), /Failed to fetch/);
  assert.equal(ch.block, 'started');
  assert.equal((await run(ch, t)).block, null);
  assert.equal(t.state.blocked, false);
  assert.equal(t.state.calls.filter((c) => c === 'list').length, 1);
});

test('a block Twitch refuses leaves nothing to undo', async () => {
  const t = twitch({ fail: { block: [{ error: new HelixError(400, 'no') }] } });
  const ch = channel();
  await assert.rejects(run(ch, t), HelixError);
  assert.equal(ch.block, undefined);
});

test('nothing is blocked when the state cannot be saved', async () => {
  const t = twitch();
  await assert.rejects(
    autoUnfollow(channel(), {
      api: t.api,
      userId: '42',
      sleep: async () => {},
      saveBlock: () => {
        throw new Error('not saved');
      },
      onUnfollowed: () => {},
    }),
    /not saved/,
  );
  assert.equal(t.state.calls.includes('block'), false);
});
