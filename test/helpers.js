// Test doubles shared by the unit tests. No dependencies beyond Node built-ins.

import { createStorage } from '../js/storage.js';

/** In-memory implementation of the Web Storage interface. */
export class MemoryStorage {
  constructor() {
    this.map = new Map();
  }

  get length() {
    return this.map.size;
  }

  key(i) {
    return [...this.map.keys()][i] ?? null;
  }

  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }

  setItem(k, v) {
    this.map.set(k, String(v));
  }

  removeItem(k) {
    this.map.delete(k);
  }
}

export function memoryAppStorage() {
  const backend = new MemoryStorage();
  return { backend, storage: createStorage(() => backend) };
}

/**
 * A fetch double. `handler(url, init)` returns { status, body, headers } or throws.
 * Every call is recorded in `calls`.
 */
export function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const { status = 200, body = {}, headers = {} } = await handler(String(url), init, calls.length);
    return new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
  };
  fn.calls = calls;
  return fn;
}

/**
 * A virtual clock. sleep() registers a timer; once pending microtasks settle, time jumps to the
 * earliest timer and resolves it, so concurrent sleepers wake in the right order.
 */
export function virtualClock(start = 1_000_000) {
  const timers = [];
  const clock = {
    time: start,
    sleeps: [],
    now: () => clock.time,
    sleep: (ms) => {
      clock.sleeps.push(ms);
      return new Promise((resolve) => {
        timers.push({ at: clock.time + Math.max(0, ms), resolve });
        setImmediate(() => {
          if (timers.length === 0) return;
          timers.sort((a, b) => a.at - b.at);
          const next = timers.shift();
          clock.time = Math.max(clock.time, next.at);
          next.resolve();
        });
      });
    },
  };
  return clock;
}

/** A promise with its resolve function exposed, for holding a fake response until a test is ready. */
export function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Lets every queued microtask and immediate run. */
export async function flush(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}
