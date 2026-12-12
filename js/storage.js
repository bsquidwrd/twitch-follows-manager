/**
 * Namespaced, failure-tolerant wrapper around localStorage.
 *
 * Every key the app writes starts with PREFIX, so "Sign out" can remove exactly the app's keys
 * and nothing else. Values are stored as JSON. Every access is wrapped in try/catch: storage can
 * be missing or throw (private mode, quota, blocked site data), and the app must keep working
 * without it, so reads fall back to a default and writes report failure by returning false.
 *
 * Key ownership (add new keys here so "Sign out" and reviewers can see them in one place):
 *   KEYS.auth       foundation (js/auth.js): tokens and user id
 *   KEYS.pkce       foundation (js/auth.js): verifier and state during the sign-in redirect
 *   KEYS.selection  js/selection.js: channels selected but not yet in a queue
 *   KEYS.followsView js/views/follows.js: list or grid
 *   KEYS.queue      js/views/queue.js: the in-progress unfollow queue
 *   KEYS.history    js/views/queue.js: finished queues
 */

export const PREFIX = 'inksweep:';

export const KEYS = Object.freeze({
  auth: 'auth',
  pkce: 'pkce',
  selection: 'selection',
  followsView: 'follows-view',
  queue: 'queue',
  history: 'history',
});

/**
 * @typedef {object} AppStorage
 * @property {(key: string, fallback?: any) => any} get  Parsed value, or fallback when missing or unreadable.
 * @property {(key: string, value: any) => boolean} set  Stores JSON; false when storage failed.
 * @property {(key: string) => boolean} remove
 * @property {() => boolean} clearAll  Removes every key that starts with PREFIX.
 * @property {() => string[]} keys  Unprefixed names of the app's stored keys.
 */

/**
 * @param {() => Storage | undefined} getBackend  Returns the Storage to use; called on every
 *   access so a backend that throws on property access is also caught.
 * @returns {AppStorage}
 */
export function createStorage(getBackend = () => globalThis.localStorage) {
  const full = (key) => PREFIX + key;

  function backend() {
    const store = getBackend();
    if (!store) {
      throw new Error('Storage unavailable');
    }
    return store;
  }

  function ownKeys() {
    const store = backend();
    const found = [];
    for (let i = 0; i < store.length; i += 1) {
      const name = store.key(i);
      if (name !== null && name.startsWith(PREFIX)) {
        found.push(name);
      }
    }
    return found;
  }

  return {
    get(key, fallback = null) {
      try {
        const raw = backend().getItem(full(key));
        return raw === null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },

    set(key, value) {
      try {
        backend().setItem(full(key), JSON.stringify(value));
        return true;
      } catch {
        return false;
      }
    },

    remove(key) {
      try {
        backend().removeItem(full(key));
        return true;
      } catch {
        return false;
      }
    },

    clearAll() {
      try {
        const store = backend();
        for (const name of ownKeys()) {
          store.removeItem(name);
        }
        return true;
      } catch {
        return false;
      }
    },

    keys() {
      try {
        return ownKeys().map((name) => name.slice(PREFIX.length));
      } catch {
        return [];
      }
    },
  };
}

/** The shared instance the app uses. Tests build their own with a fake backend. */
export const storage = createStorage();
