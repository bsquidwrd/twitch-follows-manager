/**
 * Throttled background work queue, for jobs like "one Get Videos request per followed channel".
 *
 * Task starts are spaced evenly so no more than `perMinute` start in any minute, with at most
 * `concurrency` running at once. A failing item does not stop the run: its error is recorded and
 * reported through onItem. An AuthRequiredError, an abort, or an exception thrown by onItem or
 * onProgress stops the run: every lane stops starting work, the signal passed to in-flight
 * workers aborts with that error, and the run rejects with it once all lanes have stopped.
 *
 * The default of 600 starts per minute leaves headroom under Twitch's 800 points per minute for
 * the rest of the app (the follow list, live status, unfollow checks). The Helix client also
 * watches Ratelimit-Remaining and backs off on 429, so this is the first line of defence, not
 * the only one.
 *
 * Usage:
 *   const results = await runThrottled(channels, (ch, { signal }) =>
 *     api.get('/videos', { user_id: ch.id, first: 1, sort: 'time', type: 'archive' }, { signal }), {
 *       onProgress: ({ done, total }) => { ... },
 *       onItem: (ch, value, error) => { ... },
 *       signal: ctx.signal,
 *     });
 */

import { sleep as defaultSleep } from './time.js';

export const DEFAULT_PER_MINUTE = 600;
export const DEFAULT_CONCURRENCY = 4;

/**
 * @template T, R
 * @typedef {{ item: T, value?: R, error?: unknown }} ThrottledResult
 */

/**
 * @template T, R
 * @param {T[]} items
 * @param {(item: T, ctx: { signal?: AbortSignal, index: number }) => Promise<R>} worker
 * @param {object} [options]
 * @param {number} [options.perMinute]
 * @param {number} [options.concurrency]
 * @param {(progress: { done: number, total: number }) => void} [options.onProgress]  Called once
 *   with done=0 before work starts, then after every item.
 * @param {(item: T, value: R | undefined, error: unknown) => void} [options.onItem]  Called as
 *   each item finishes, in completion order.
 * @param {AbortSignal} [options.signal]  Aborting stops new starts and rejects with signal.reason.
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [options.sleep]
 * @param {() => number} [options.now]
 * @returns {Promise<ThrottledResult<T, R>[]>} Results in input order.
 */
export async function runThrottled(items, worker, options = {}) {
  const {
    perMinute = DEFAULT_PER_MINUTE,
    concurrency = DEFAULT_CONCURRENCY,
    onProgress = () => {},
    onItem = () => {},
    signal,
    sleep = defaultSleep,
    now = () => Date.now(),
  } = options;

  const total = items.length;
  const interval = 60000 / perMinute;
  const results = new Array(total);
  let next = 0;
  let done = 0;
  let nextStartAt = now();
  /** @type {unknown} */
  let fatal = null;

  onProgress({ done, total });

  // Workers and sleeps get this signal so one lane's fatal error stops the others' work too.
  const stop = new AbortController();
  const onAbort = () => stop.abort(signal.reason);
  if (signal?.aborted) {
    onAbort();
  } else {
    signal?.addEventListener('abort', onAbort, { once: true });
  }

  function fail(err) {
    if (fatal === null) {
      fatal = err;
      stop.abort(err);
    }
  }

  async function lane() {
    while (next < total && fatal === null) {
      stop.signal.throwIfAborted();
      const index = next;
      next += 1;

      // Reserve a start slot before sleeping so lanes never share one.
      const slot = Math.max(now(), nextStartAt);
      nextStartAt = slot + interval;
      const wait = slot - now();
      if (wait > 0) {
        await sleep(wait, stop.signal);
      }
      stop.signal.throwIfAborted();
      if (fatal !== null) {
        return;
      }

      const item = items[index];
      let value;
      let error;
      try {
        value = await worker(item, { signal: stop.signal, index });
      } catch (err) {
        if (stop.signal.aborted || (err && err.name === 'AuthRequiredError')) {
          throw err;
        }
        error = err;
      }
      if (fatal !== null) {
        return;
      }
      results[index] = error === undefined ? { item, value } : { item, error };
      done += 1;
      onItem(item, value, error);
      onProgress({ done, total });
    }
  }

  const lanes = Array.from({ length: Math.max(1, Math.min(concurrency, total)) }, () =>
    lane().catch(fail),
  );
  try {
    await Promise.all(lanes);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (fatal !== null) {
    throw signal?.aborted ? signal.reason : fatal;
  }
  signal?.throwIfAborted();
  return results;
}
