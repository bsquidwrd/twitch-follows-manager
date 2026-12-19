/**
 * Automatic unfollowing, one channel at a time. No DOM and no storage, so it runs under node --test.
 *
 * Twitch has no unfollow endpoint, but blocking a channel removes the follow (in both directions),
 * and unblocking does not restore it. So: block, wait until the follow is gone, unblock.
 *
 * The caller saves every block change before this module acts on it. A run that is cut off at any
 * point (closed tab, lost connection, ended session) can be started again with the saved channel and
 * picks up where it stopped, including the unblock.
 */

import { HelixError } from '../twitch-api.js';
import { BLOCK, isStillFollowed } from './queue-model.js';

/** Waits between follow checks after a block, in case Twitch takes a moment to drop the follow. */
export const CHECK_DELAYS_MS = [0, 500, 1000, 2000, 4000];

/** A 4xx means Twitch refused the request. A 5xx or a lost connection may still have gone through. */
function wasRefused(error) {
  return error instanceof HelixError && error.status >= 400 && error.status < 500;
}

/**
 * Which of these users the signed-in user has blocked.
 *
 * @param {any} body  A Get User Block List response.
 * @returns {Set<string>}
 */
export function readBlockedIds(body) {
  if (!Array.isArray(body?.data)) {
    throw new Error('Twitch returned an unexpected response for the block list.');
  }
  return new Set(body.data.map((row) => row?.user_id));
}

/**
 * @param {import('./queue-model.js').QueueChannel} channel  As saved, with any `block` from an
 *   earlier attempt.
 * @param {object} deps
 * @param {{ get: Function, put: Function, del: Function }} deps.api
 * @param {string} deps.userId  The signed-in user.
 * @param {(block: string | null) => void} deps.saveBlock  Saves the channel's block (see BLOCK).
 *   Throw from it to stop before Twitch is asked to block anything.
 * @param {() => void} deps.onUnfollowed  Called once the follow is gone.
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} deps.sleep
 * @param {AbortSignal} [deps.signal]
 * @returns {Promise<{ block: string | null }>}  The channel's final block. Rejects when a step failed;
 *   the last saved block then says what is left to undo.
 */
export async function autoUnfollow(channel, { api, userId, saveBlock, onUnfollowed, sleep, signal }) {
  const keep = channel.keepBlocked === true;
  const target = { target_user_id: channel.id };
  let block = channel.block ?? null;

  const setBlock = (next) => {
    saveBlock(next);
    block = next;
  };
  const stillFollowed = async () =>
    isStillFollowed(
      await api.get('/channels/followed', { user_id: userId, broadcaster_id: channel.id }, { signal }),
      channel.id,
    );

  let followed = await stillFollowed();

  if (followed || keep) {
    const resumed = block !== null;
    if (!resumed) {
      // Only before the first block: afterwards the block list would show the app's own block.
      const body = await api.get('/users/blocks', { broadcaster_id: userId, user_id: channel.id }, { signal });
      setBlock(readBlockedIds(body).has(channel.id) ? BLOCK.existing : BLOCK.started);
    }
    if (followed || block !== BLOCK.existing) {
      try {
        await api.put('/users/blocks', target, { signal });
      } catch (error) {
        if (!resumed && block === BLOCK.started && wasRefused(error)) setBlock(null);
        throw error;
      }
    }
    for (const delay of CHECK_DELAYS_MS) {
      if (!followed) break;
      if (delay > 0) await sleep(delay, signal);
      followed = await stillFollowed();
    }
    if (followed) {
      if (block !== BLOCK.existing && !keep) {
        await api.del('/users/blocks', target, { signal });
        setBlock(null);
      }
      throw new Error(`Twitch still shows you following ${channel.displayName} after they were blocked.`);
    }
  }

  onUnfollowed();
  if (block === null || block === BLOCK.existing) {
    return { block };
  }
  if (keep) {
    return { block: BLOCK.kept };
  }
  if (block !== BLOCK.removed) setBlock(BLOCK.removed);
  await api.del('/users/blocks', target, { signal });
  return { block: null };
}
