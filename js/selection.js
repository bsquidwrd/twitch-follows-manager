/**
 * The channels the user has selected but not yet put in a queue.
 *
 * There is one selection, shared by the follow list (which ticks channels) and the queue view (which
 * reviews them before starting), so the two cannot disagree. It is kept in the order channels were
 * added, saved under KEYS.selection on every change, and tagged with the Twitch account it belongs to.
 * Every change dispatches EVENTS.selectionChanged on the bus.
 *
 * Stored shape: { version: 1, userId, channels: Channel[] }. The key is removed when nothing is selected.
 */

import { EVENTS } from './events.js';
import { KEYS } from './storage.js';
import { belongsTo, normalizeChannels } from './views/queue-model.js';

export const SELECTION_VERSION = 1;

/**
 * @typedef {import('./events.js').Channel} Channel
 * @typedef {ReturnType<typeof createSelection>} Selection
 */

/**
 * @param {{ storage: import('./storage.js').AppStorage, bus: EventTarget, userId: string,
 *   signal: AbortSignal, onSaveFailed?: () => void }} options  `onSaveFailed` is called once.
 */
export function createSelection({ storage, bus, userId, signal, onSaveFailed = () => {} }) {
  /** @type {Channel[]} */
  let channels = read();
  let saveFailed = false;
  let warned = false;

  /** The stored selection. Another account's, or an unreadable one, counts as empty. */
  function read() {
    const raw = storage.get(KEYS.selection);
    return raw?.version === SELECTION_VERSION && belongsTo(raw, userId) ? normalizeChannels(raw.channels) : [];
  }

  /** False once the session is gone, so nothing is written back after "Clear all" emptied storage. */
  function hasSession() {
    return !signal.aborted && storage.keys().includes(KEYS.auth);
  }

  function changed() {
    bus.dispatchEvent(new CustomEvent(EVENTS.selectionChanged));
  }

  function update(next) {
    if (next.length === channels.length && next.every((ch, i) => ch.id === channels[i].id)) return;
    channels = next;
    if (hasSession()) {
      saveFailed =
        channels.length > 0
          ? !storage.set(KEYS.selection, { version: SELECTION_VERSION, userId, channels })
          : !storage.remove(KEYS.selection);
      if (saveFailed && !warned) {
        warned = true;
        onSaveFailed();
      }
    }
    changed();
  }

  return {
    /** @returns {Channel[]}  In the order they were added. */
    channels: () => [...channels],
    /** @returns {Set<string>} */
    ids: () => new Set(channels.map((ch) => ch.id)),
    /** Adds channels that are not selected yet. @param {Channel[]} more */
    add(more) {
      update(normalizeChannels([...channels, ...more]));
    },
    /** @param {Iterable<string>} ids */
    remove(ids) {
      const drop = new Set(ids);
      update(channels.filter((ch) => !drop.has(ch.id)));
    },
    /** Drops every channel whose id is not given. @param {Iterable<string>} ids */
    keepOnly(ids) {
      const keep = new Set(ids);
      update(channels.filter((ch) => keep.has(ch.id)));
    },
    clear() {
      update([]);
    },
    /** Takes over what another tab saved. */
    sync() {
      // After a failed save, storage does not hold this tab's selection, so it is not a source of truth.
      if (saveFailed || !hasSession()) return;
      const stored = read();
      if (JSON.stringify(stored) === JSON.stringify(channels)) return;
      channels = stored;
      changed();
    },
  };
}
