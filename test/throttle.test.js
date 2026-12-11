import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AuthRequiredError } from '../js/auth.js';
import { runThrottled } from '../js/throttle.js';
import { flush, virtualClock } from './helpers.js';

test('starts are spaced to stay under perMinute and progress is reported', async () => {
  const clock = virtualClock(0);
  const starts = [];
  const progress = [];
  const items = Array.from({ length: 10 }, (_, i) => i);

  const results = await runThrottled(
    items,
    async (item) => {
      starts.push(clock.now());
      return item * 2;
    },
    { perMinute: 600, concurrency: 3, sleep: clock.sleep, now: clock.now, onProgress: (p) => progress.push(p) },
  );

  assert.deepEqual(results.map((r) => r.value), items.map((i) => i * 2));
  // 600 per minute = one start every 100 ms.
  const sorted = [...starts].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i += 1) {
    assert.ok(sorted[i] - sorted[i - 1] >= 100, `gap ${sorted[i] - sorted[i - 1]}`);
  }
  assert.deepEqual(progress[0], { done: 0, total: 10 });
  assert.deepEqual(progress.at(-1), { done: 10, total: 10 });
  assert.equal(progress.length, 11);
});

test('never more than perMinute starts inside any 60 second window', async () => {
  const clock = virtualClock(0);
  const starts = [];
  await runThrottled(
    Array.from({ length: 50 }, (_, i) => i),
    async () => {
      starts.push(clock.now());
    },
    { perMinute: 20, concurrency: 4, sleep: clock.sleep, now: clock.now },
  );
  for (const s of starts) {
    const inWindow = starts.filter((t) => t >= s && t < s + 60000).length;
    assert.ok(inWindow <= 20, `${inWindow} starts in a minute`);
  }
});

test('respects concurrency', async () => {
  let running = 0;
  let peak = 0;
  await runThrottled(
    Array.from({ length: 12 }, (_, i) => i),
    async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 2));
      running -= 1;
    },
    { perMinute: 1_000_000, concurrency: 3 },
  );
  assert.equal(peak, 3);
});

test('a failing item is recorded and the run continues', async () => {
  const seen = [];
  const results = await runThrottled(
    ['a', 'b', 'c'],
    async (item) => {
      if (item === 'b') throw new Error('boom');
      return item.toUpperCase();
    },
    { perMinute: 1_000_000, concurrency: 1, onItem: (item, value, error) => seen.push([item, value, error?.message]) },
  );
  assert.equal(results[0].value, 'A');
  assert.equal(results[1].error.message, 'boom');
  assert.equal(results[2].value, 'C');
  assert.deepEqual(seen, [['a', 'A', undefined], ['b', undefined, 'boom'], ['c', 'C', undefined]]);
});

test('AuthRequiredError stops the run', async () => {
  let calls = 0;
  await assert.rejects(
    runThrottled(
      [1, 2, 3, 4],
      async () => {
        calls += 1;
        throw new AuthRequiredError();
      },
      { perMinute: 1_000_000, concurrency: 1 },
    ),
    AuthRequiredError,
  );
  assert.equal(calls, 1);
});

test('aborting stops new starts and rejects with the reason', async () => {
  const controller = new AbortController();
  let calls = 0;
  const run = runThrottled(
    [1, 2, 3, 4, 5],
    async () => {
      calls += 1;
      if (calls === 2) controller.abort(new Error('signed out'));
    },
    { perMinute: 6000, concurrency: 1, signal: controller.signal },
  );
  await assert.rejects(run, /signed out/);
  assert.equal(calls, 2);
});

test('an empty list resolves immediately', async () => {
  const progress = [];
  assert.deepEqual(await runThrottled([], async () => 1, { onProgress: (p) => progress.push(p) }), []);
  assert.deepEqual(progress, [{ done: 0, total: 0 }]);
});

test('a throwing onItem rejects the run and stops every lane', async () => {
  const clock = virtualClock(0);
  const started = [];
  const run = runThrottled(
    Array.from({ length: 20 }, (_, i) => i),
    async (item) => {
      started.push(item);
      await clock.sleep(item === 0 ? 0 : 300);
      return item;
    },
    {
      perMinute: 600,
      concurrency: 3,
      sleep: clock.sleep,
      now: clock.now,
      onItem: (item) => {
        if (item === 0) throw new Error('render failed');
      },
    },
  );
  await assert.rejects(run, /render failed/);
  const startedAtReject = started.length;
  await flush(200);
  assert.equal(started.length, startedAtReject, 'no lane starts work after the run rejected');
  assert.ok(startedAtReject < 20);
});

test('a throwing onProgress rejects the run and stops every lane', async () => {
  const started = [];
  await assert.rejects(
    runThrottled(
      Array.from({ length: 20 }, (_, i) => i),
      async (item) => {
        started.push(item);
        await new Promise((r) => setTimeout(r, 2));
      },
      {
        perMinute: 1_000_000,
        concurrency: 3,
        onProgress: ({ done }) => {
          if (done === 1) throw new Error('progress failed');
        },
      },
    ),
    /progress failed/,
  );
  const startedAtReject = started.length;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(started.length, startedAtReject);
});
