/**
 * Minimal Twitch Helix client.
 *
 * - Sends Client-Id and a Bearer user token on every request.
 * - On 401, retries once: with the stored token if another call already refreshed it, otherwise
 *   with a freshly refreshed one. A second 401 ends the session through auth.endSession(), so
 *   the shell shows the sign-in screen.
 * - Tracks Ratelimit-Remaining / Ratelimit-Reset from each response and waits for the bucket to
 *   reset when it is nearly empty. On 429 it waits until Ratelimit-Reset (or backs off
 *   exponentially when the header is missing) and retries.
 * - Cursor paging via pages() / getAll().
 *
 * Usage (see docs/architecture.md):
 *   const users = await api.get('/users', { id: ['1', '2'] });
 *   const follows = await api.getAll('/channels/followed', { user_id: me.id });
 */

import { HELIX_BASE_URL } from './config.js';
import { AuthRequiredError } from './auth.js';
import { sleep as defaultSleep } from './time.js';

/** Stop and wait for the reset when this many points or fewer are left. */
const RATE_LIMIT_RESERVE = 5;
const MAX_429_RETRIES = 5;
const MAX_BACKOFF_MS = 60 * 1000;

/** A non-2xx Helix response. */
export class HelixError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message);
    this.name = 'HelixError';
    this.status = status;
  }
}

/**
 * Splits a list into arrays of at most `size` items (Get Users and Get Streams take 100 ids).
 *
 * @template T
 * @param {T[]} items
 * @param {number} [size]
 * @returns {T[][]}
 */
export function chunk(items, size = 100) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Builds a Helix URL. Array values become repeated parameters (id=1&id=2); null and undefined
 * values are skipped.
 *
 * @param {string} baseUrl
 * @param {string} path
 * @param {Record<string, string | number | Array<string | number> | null | undefined>} params
 * @returns {string}
 */
export function buildUrl(baseUrl, path, params = {}) {
  const url = new URL(baseUrl + path);
  for (const [name, value] of Object.entries(params)) {
    if (value === null || value === undefined) {
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      url.searchParams.append(name, String(item));
    }
  }
  return url.toString();
}

/**
 * @param {object} deps
 * @param {{
 *   getAccessToken: () => Promise<string>,
 *   refresh: () => Promise<{ accessToken: string }>,
 *   endSession?: () => Error,
 * }} deps.auth
 * @param {string} deps.clientId
 * @param {typeof fetch} [deps.fetch]
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [deps.sleep]
 * @param {() => number} [deps.now]
 * @param {string} [deps.baseUrl]
 */
export function createHelixClient({
  auth,
  clientId,
  fetch: fetchFn = (...args) => globalThis.fetch(...args),
  sleep = defaultSleep,
  now = () => Date.now(),
  baseUrl = HELIX_BASE_URL,
}) {
  /** Last known bucket state; null until a response carries the headers. */
  const rateLimit = { limit: null, remaining: null, resetAt: null };

  function readRateLimit(res) {
    const limit = Number.parseInt(res.headers.get('Ratelimit-Limit') ?? '', 10);
    const remaining = Number.parseInt(res.headers.get('Ratelimit-Remaining') ?? '', 10);
    const reset = Number.parseInt(res.headers.get('Ratelimit-Reset') ?? '', 10);
    if (Number.isFinite(limit)) rateLimit.limit = limit;
    if (Number.isFinite(remaining)) rateLimit.remaining = remaining;
    if (Number.isFinite(reset)) rateLimit.resetAt = reset * 1000;
  }

  async function waitForBucket(signal) {
    if (rateLimit.remaining === null || rateLimit.resetAt === null) {
      return;
    }
    if (rateLimit.remaining > RATE_LIMIT_RESERVE) {
      return;
    }
    const wait = rateLimit.resetAt - now();
    if (wait > 0) {
      await sleep(wait + 250, signal);
    }
    rateLimit.remaining = null;
  }

  async function send(method, url, token, signal) {
    return fetchFn(url, {
      method,
      headers: { 'Client-Id': clientId, Authorization: `Bearer ${token}` },
      signal,
    });
  }

  /**
   * Call a Helix endpoint and return the parsed JSON body, or null for 204 No Content.
   *
   * @param {'GET' | 'PUT' | 'DELETE'} method
   * @param {string} path  e.g. "/users"
   * @param {Record<string, any>} [params]
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<any>}
   */
  async function request(method, path, params = {}, { signal } = {}) {
    const url = buildUrl(baseUrl, path, params);
    let token = await auth.getAccessToken();
    let refreshed = false;
    let rateLimited = 0;

    for (;;) {
      await waitForBucket(signal);
      const res = await send(method, url, token, signal);
      readRateLimit(res);

      if (res.status === 401 && !refreshed) {
        refreshed = true;
        const stored = await auth.getAccessToken();
        // A different stored token means another call refreshed while this one was in flight.
        token = stored !== token ? stored : (await auth.refresh()).accessToken;
        continue;
      }
      if (res.status === 401) {
        throw auth.endSession ? auth.endSession() : new AuthRequiredError();
      }
      if (res.status === 429 && rateLimited < MAX_429_RETRIES) {
        rateLimited += 1;
        const untilReset = rateLimit.resetAt === null ? 0 : rateLimit.resetAt - now();
        const backoff = Math.min(1000 * 2 ** (rateLimited - 1), MAX_BACKOFF_MS);
        await sleep(Math.max(untilReset + 250, backoff), signal);
        rateLimit.remaining = null;
        continue;
      }
      if (!res.ok) {
        let message = `Twitch API error (HTTP ${res.status})`;
        try {
          const body = await res.json();
          if (body?.message) message = `${message}: ${body.message}`;
        } catch {
          // Body was not JSON; keep the generic message.
        }
        throw new HelixError(res.status, message);
      }
      return res.status === 204 ? null : res.json();
    }
  }

  const get = (path, params, options) => request('GET', path, params, options);
  const put = (path, params, options) => request('PUT', path, params, options);
  const del = (path, params, options) => request('DELETE', path, params, options);

  /**
   * Yields each page's `data` array, following pagination.cursor until it is empty.
   * Sets first=100 unless the caller passes `first`.
   *
   * @param {string} path
   * @param {Record<string, any>} [params]
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {AsyncGenerator<any[]>}
   */
  async function* pages(path, params = {}, options = {}) {
    let after;
    do {
      const body = await get(path, { first: 100, ...params, after }, options);
      yield body.data ?? [];
      after = body.pagination?.cursor || undefined;
    } while (after);
  }

  /**
   * Every item across all pages.
   *
   * @param {string} path
   * @param {Record<string, any>} [params]
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<any[]>}
   */
  async function getAll(path, params = {}, options = {}) {
    const all = [];
    for await (const page of pages(path, params, options)) {
      all.push(...page);
    }
    return all;
  }

  return { get, put, del, pages, getAll, rateLimit };
}
