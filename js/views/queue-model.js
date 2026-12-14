/**
 * Pure state for the unfollow queue and its history. No DOM, no storage, no network, so it runs
 * under node --test. Every function returns a new object instead of mutating its input.
 *
 * Stored shapes (KEYS.queue and KEYS.history):
 *
 *   Queue: {
 *     version: 1, id, userId (Twitch account the queue belongs to), createdAt (ISO string),
 *     openedId (channel id opened on Twitch, or null),
 *     mode: 'auto' (only on automatic queues),
 *     channels: [{ id, login, displayName, profileImageUrl, status: 'pending' | 'done' | 'skipped',
 *       keepBlocked: true (only when the user asked for it), block (see BLOCK; only while blocked) }]
 *   }
 *
 *   History: [{
 *     version: 1, id, userId, createdAt, finishedAt,
 *     channels: [{ id, login, displayName, profileImageUrl, outcome: 'unfollowed' | 'skipped',
 *       blocked: true (only when last known to be blocked) }]
 *   }]  newest first
 *
 * The current channel is always the first pending one, so skipping or finishing a channel
 * advances the queue and a resumed queue lands on the same channel it left off at.
 *
 * Exported history file: { app: 'ink-sweep', type: 'history', version: 1, exportedAt, entries: History }
 * with one Twitch account's entries.
 */

export const QUEUE_VERSION = 1;

export const STATUS = Object.freeze({
  pending: 'pending',
  done: 'done',
  skipped: 'skipped',
});

export const OUTCOME = Object.freeze({
  unfollowed: 'unfollowed',
  skipped: 'skipped',
});

/**
 * Why a queued channel is blocked, as far as the app knows. A channel without one is not blocked.
 * `started` is saved before the block is sent, so an interrupted run can always undo it.
 */
export const BLOCK = Object.freeze({
  /** The app blocked them, or was about to, and has not seen the follow go away yet. */
  started: 'started',
  /** The app blocked them and the follow is gone; the unblock has not gone through yet. */
  removed: 'removed',
  /** The user had already blocked them, so the app never unblocks them. */
  existing: 'existing',
  /** The app blocked them and the user asked to keep them that way. */
  kept: 'kept',
});

const BLOCKS = new Set(Object.values(BLOCK));
const STATUSES = new Set(Object.values(STATUS));
const OUTCOMES = new Set(Object.values(OUTCOME));

/** Twitch logins are letters, digits, and underscores; anything else never reaches a URL. */
const LOGIN_PATTERN = /^[A-Za-z0-9_]{1,25}$/;

/** Marks a JSON file as an Ink Sweep history export. Raise the version when old files stop being readable. */
const HISTORY_FILE = Object.freeze({ app: 'ink-sweep', type: 'history', version: 1 });

/**
 * @typedef {{ id: string, login: string, displayName: string, profileImageUrl: string }} Channel
 * @typedef {Channel & { status: 'pending' | 'done' | 'skipped', keepBlocked?: boolean,
 *   block?: 'started' | 'removed' | 'existing' | 'kept' }} QueueChannel
 * @typedef {{ version: number, id: string, userId: string | null, createdAt: string, openedId: string | null,
 *   mode?: 'auto', channels: QueueChannel[] }} Queue
 * @typedef {Channel & { outcome: 'unfollowed' | 'skipped', blocked?: boolean }} HistoryChannel
 * @typedef {{ version: number, id: string, userId: string | null, createdAt: string, finishedAt: string,
 *   channels: HistoryChannel[] }} HistoryEntry
 */

function readUserId(raw) {
  return typeof raw.userId === 'string' && raw.userId !== '' ? raw.userId : null;
}

/**
 * True when a stored queue or history entry belongs to the signed-in Twitch account. Anything
 * without a matching user id (another account on this browser) is left alone and not shown.
 *
 * @param {{ userId?: string | null } | null | undefined} item
 * @param {string} userId
 */
export function belongsTo(item, userId) {
  return Boolean(item) && item.userId === userId;
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDateString(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/**
 * Validates and copies a channel from the bus or from storage.
 *
 * @param {any} raw
 * @returns {Channel | null}  null when the id or login is unusable.
 */
export function normalizeChannel(raw) {
  if (!isObject(raw)) {
    return null;
  }
  const { id, login } = raw;
  if (typeof id !== 'string' || id === '' || typeof login !== 'string' || !LOGIN_PATTERN.test(login)) {
    return null;
  }
  const displayName = typeof raw.displayName === 'string' && raw.displayName !== '' ? raw.displayName : login;
  const profileImageUrl =
    typeof raw.profileImageUrl === 'string' && raw.profileImageUrl.startsWith('https://')
      ? raw.profileImageUrl
      : '';
  return { id, login, displayName, profileImageUrl };
}

/**
 * Normalizes a list of channels, dropping invalid entries and repeated ids.
 *
 * @param {any} list
 * @returns {Channel[]}
 */
export function normalizeChannels(list) {
  if (!Array.isArray(list)) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const channel = normalizeChannel(raw);
    if (channel && !seen.has(channel.id)) {
      seen.add(channel.id);
      out.push(channel);
    }
  }
  return out;
}

/** @param {string} login */
export function channelUrl(login) {
  return `https://www.twitch.tv/${encodeURIComponent(login)}`;
}

function toPending(channel, keepBlocked) {
  return { ...channel, status: STATUS.pending, ...(keepBlocked.has(channel.id) ? { keepBlocked: true } : {}) };
}

/**
 * @param {any[]} channels
 * @param {{ id: string, now: Date, userId?: string | null, auto?: boolean, keepBlocked?: Set<string> }} options
 *   `keepBlocked`: ids an automatic queue should leave blocked.
 * @returns {Queue}
 */
export function createQueue(channels, { id, now, userId = null, auto = false, keepBlocked = new Set() }) {
  return {
    version: QUEUE_VERSION,
    id,
    userId,
    createdAt: now.toISOString(),
    openedId: null,
    ...(auto ? { mode: 'auto' } : {}),
    channels: normalizeChannels(channels).map((ch) => toPending(ch, keepBlocked)),
  };
}

/**
 * Appends channels that are not already in the queue (in any status).
 *
 * @param {Queue} queue
 * @param {any[]} channels
 * @param {Set<string>} [keepBlocked]  Ids an automatic queue should leave blocked.
 * @returns {{ queue: Queue, added: number }}
 */
export function addChannels(queue, channels, keepBlocked = new Set()) {
  const have = new Set(queue.channels.map((ch) => ch.id));
  const fresh = normalizeChannels(channels).filter((ch) => !have.has(ch.id));
  return {
    queue: { ...queue, channels: [...queue.channels, ...fresh.map((ch) => toPending(ch, keepBlocked))] },
    added: fresh.length,
  };
}

/**
 * @param {Queue} queue
 * @returns {QueueChannel | null}  The first pending channel.
 */
export function currentChannel(queue) {
  return queue.channels.find((ch) => ch.status === STATUS.pending) ?? null;
}

/** @param {Queue} queue */
export function isFinished(queue) {
  return currentChannel(queue) === null;
}

/**
 * @param {Queue} queue
 * @returns {{ position: number, total: number, done: number, skipped: number, pending: number }}
 *   `position` is the 1-based number of the current channel ("3 of 12"), or `total` when finished.
 */
export function progress(queue) {
  let done = 0;
  let skipped = 0;
  for (const ch of queue.channels) {
    if (ch.status === STATUS.done) done += 1;
    if (ch.status === STATUS.skipped) skipped += 1;
  }
  const total = queue.channels.length;
  const pending = total - done - skipped;
  return { position: pending === 0 ? total : done + skipped + 1, total, done, skipped, pending };
}

/**
 * Sets a pending channel's status. Channels already done or skipped are left alone, so a late
 * follow check cannot overwrite a choice the user made meanwhile.
 *
 * @param {Queue} queue
 * @param {string} channelId
 * @param {'done' | 'skipped'} status
 * @returns {Queue}
 */
function settle(queue, channelId, status) {
  const index = queue.channels.findIndex((ch) => ch.id === channelId);
  if (index === -1 || queue.channels[index].status !== STATUS.pending) {
    return queue;
  }
  const channels = queue.channels.slice();
  channels[index] = { ...channels[index], status };
  return { ...queue, channels, openedId: queue.openedId === channelId ? null : queue.openedId };
}

/** @param {Queue} queue @param {string} channelId */
export function markDone(queue, channelId) {
  return settle(queue, channelId, STATUS.done);
}

/** @param {Queue} queue @param {string} channelId */
export function markSkipped(queue, channelId) {
  return settle(queue, channelId, STATUS.skipped);
}

/** @param {Queue | null} queue */
export function isAuto(queue) {
  return queue?.mode === 'auto';
}

/** Turns an automatic queue into a manual one. "Keep blocked" choices no longer apply. @param {Queue} queue */
export function toManual(queue) {
  const { mode, ...rest } = queue;
  return { ...rest, channels: rest.channels.map(({ keepBlocked, ...ch }) => ch) };
}

/**
 * Records why a channel is blocked, or with null that they are not.
 *
 * @param {Queue | null} queue
 * @param {string} channelId
 * @param {string | null} block  One of BLOCK.
 * @returns {Queue | null}  null when the channel is not in this queue.
 */
export function setBlock(queue, channelId, block) {
  const index = queue ? queue.channels.findIndex((ch) => ch.id === channelId) : -1;
  if (index === -1) {
    return null;
  }
  const { block: _old, ...channel } = queue.channels[index];
  const channels = queue.channels.slice();
  channels[index] = block ? { ...channel, block } : channel;
  return { ...queue, channels };
}

/**
 * True when the app blocked this channel, or may have, and still has to unblock them.
 *
 * @param {QueueChannel | null | undefined} channel
 */
export function needsUnblock(channel) {
  return Boolean(channel) && !channel.keepBlocked && (channel.block === BLOCK.started || channel.block === BLOCK.removed);
}

/**
 * Marks a channel done after the API confirmed the follow is gone. Unlike markDone this also
 * upgrades a skipped channel: the user skipped them while the check was running, but the unfollow
 * happened, so history should say so.
 *
 * @param {Queue | null} queue  The queue as it is now, after the check settled.
 * @param {string} channelId
 * @returns {{ queue: Queue | null, outcome: 'done' | 'upgraded' | 'unchanged' | 'absent' }}
 *   `done`: they were pending (the normal path, the queue moves on). `upgraded`: they were skipped
 *   and are now done. `unchanged`: they were already done. `absent`: no queue, or the queue was replaced and no
 *   longer holds the channel.
 */
export function confirmUnfollowed(queue, channelId) {
  const index = queue ? queue.channels.findIndex((ch) => ch.id === channelId) : -1;
  if (index === -1) {
    return { queue, outcome: 'absent' };
  }
  const status = queue.channels[index].status;
  if (status === STATUS.pending) {
    return { queue: markDone(queue, channelId), outcome: 'done' };
  }
  if (status === STATUS.done) {
    return { queue, outcome: 'unchanged' };
  }
  const channels = queue.channels.slice();
  channels[index] = { ...channels[index], status: STATUS.done };
  return { queue: { ...queue, channels }, outcome: 'upgraded' };
}

/**
 * @param {Queue | null} queue
 * @param {string} channelId
 * @returns {boolean}  true when this channel is the one on screen.
 */
export function isCurrent(queue, channelId) {
  return Boolean(queue) && currentChannel(queue)?.id === channelId;
}

/**
 * The Queue tab's label: where a running queue is, or how many channels are selected for the next one.
 *
 * @param {Queue | null} queue
 * @param {number} selectedCount
 * @returns {string}
 */
export function queueTabLabel(queue, selectedCount) {
  if (queue) {
    const { position, total } = progress(queue);
    return `Queue (${position} of ${total})`;
  }
  return selectedCount > 0 ? `Queue (${selectedCount})` : 'Queue';
}

/**
 * Tracks follow checks per channel, so a check still running for one channel never blocks the
 * next channel's check, and two checks of the same channel never overlap. Automatic checks of the
 * same channel closer together than `minIntervalMs` are dropped; manual checks ignore that.
 *
 * @param {{ minIntervalMs: number }} options
 */
export function createCheckGate({ minIntervalMs }) {
  const running = new Set();
  const lastAuto = new Map();
  return {
    /** @returns {boolean}  true when the caller may start a check; call finish() when it settles. */
    tryStart(channelId, { manual = false, now }) {
      if (running.has(channelId)) {
        return false;
      }
      if (!manual) {
        const last = lastAuto.get(channelId);
        if (last !== undefined && now - last < minIntervalMs) {
          return false;
        }
        lastAuto.set(channelId, now);
      }
      running.add(channelId);
      return true;
    },
    finish(channelId) {
      running.delete(channelId);
    },
    isRunning(channelId) {
      return running.has(channelId);
    },
  };
}

/**
 * Records that the user opened this channel on Twitch, so returning to the page triggers a check.
 *
 * @param {Queue} queue
 * @param {string} channelId
 * @returns {Queue}
 */
export function markOpened(queue, channelId) {
  return queue.openedId === channelId ? queue : { ...queue, openedId: channelId };
}

/**
 * Reads a Get Followed Channels response made with user_id and broadcaster_id.
 *
 * @param {any} body
 * @param {string} channelId
 * @returns {boolean}  true when the user still follows the channel.
 */
export function isStillFollowed(body, channelId) {
  if (!isObject(body) || !Array.isArray(body.data)) {
    throw new Error('Twitch returned an unexpected response for the follow check.');
  }
  return body.data.some((row) => isObject(row) && row.broadcaster_id === channelId);
}

/**
 * Validates a stored queue.
 *
 * @param {any} raw
 * @returns {Queue}
 * @throws {Error} when the value is not a usable queue.
 */
export function parseQueue(raw) {
  if (!isObject(raw) || raw.version !== QUEUE_VERSION || typeof raw.id !== 'string' || !isDateString(raw.createdAt)) {
    throw new Error('Stored queue is not readable.');
  }
  if (!Array.isArray(raw.channels) || raw.channels.length === 0) {
    throw new Error('Stored queue has no channels.');
  }
  const seen = new Set();
  const channels = raw.channels.map((item) => {
    const channel = normalizeChannel(item);
    if (!channel || !STATUSES.has(item.status) || seen.has(channel.id)) {
      throw new Error('Stored queue has an unreadable channel.');
    }
    seen.add(channel.id);
    return {
      ...channel,
      status: item.status,
      ...(item.keepBlocked === true ? { keepBlocked: true } : {}),
      ...(BLOCKS.has(item.block) ? { block: item.block } : {}),
    };
  });
  const openedId =
    typeof raw.openedId === 'string' && channels.some((ch) => ch.id === raw.openedId && ch.status === STATUS.pending)
      ? raw.openedId
      : null;
  return {
    version: QUEUE_VERSION,
    id: raw.id,
    userId: readUserId(raw),
    createdAt: raw.createdAt,
    openedId,
    ...(raw.mode === 'auto' ? { mode: 'auto' } : {}),
    channels,
  };
}

/**
 * Reads a queue value from storage (already JSON-parsed), for example one another tab wrote.
 *
 * @param {any} raw  The stored value; null or undefined when the key is missing.
 * @returns {{ queue: Queue | null, error: boolean }}  `error` when a value is present but unusable.
 */
export function parseStoredQueue(raw) {
  if (raw === null || raw === undefined) {
    return { queue: null, error: false };
  }
  try {
    return { queue: parseQueue(raw), error: false };
  } catch {
    return { queue: null, error: true };
  }
}

/**
 * Like parseStoredQueue, from the raw JSON text a `storage` event carries.
 *
 * @param {string | null} text
 * @returns {{ queue: Queue | null, error: boolean }}
 */
export function parseQueueText(text) {
  if (text === null) {
    return { queue: null, error: false };
  }
  try {
    return parseStoredQueue(JSON.parse(text));
  } catch {
    return { queue: null, error: true };
  }
}

/**
 * Turns a queue into a history entry. Channels never reached (still pending, when the queue was
 * ended early) are recorded as skipped, unless an automatic run had already removed the follow.
 *
 * @param {Queue} queue
 * @param {{ now: Date }} options
 * @returns {HistoryEntry}
 */
export function buildHistoryEntry(queue, { now }) {
  return {
    version: QUEUE_VERSION,
    id: queue.id,
    userId: queue.userId ?? null,
    createdAt: queue.createdAt,
    finishedAt: now.toISOString(),
    channels: queue.channels.map(({ id, login, displayName, profileImageUrl, status, block }) => ({
      id,
      login,
      displayName,
      profileImageUrl,
      outcome: status === STATUS.done || block === BLOCK.removed ? OUTCOME.unfollowed : OUTCOME.skipped,
      ...(block ? { blocked: true } : {}),
    })),
  };
}

/**
 * True when the queue holds anything worth keeping in history: at least one channel the user
 * unfollowed or skipped, or that may have been left blocked. A queue ended before any step is
 * just dropped.
 *
 * @param {Queue} queue
 */
export function hasActivity(queue) {
  return queue.channels.some((ch) => ch.status !== STATUS.pending || Boolean(ch.block));
}

/**
 * @param {any} raw
 * @returns {HistoryEntry | null}
 */
function parseHistoryEntry(raw) {
  if (
    !isObject(raw) ||
    typeof raw.id !== 'string' ||
    !isDateString(raw.createdAt) ||
    !isDateString(raw.finishedAt) ||
    !Array.isArray(raw.channels)
  ) {
    return null;
  }
  const channels = [];
  for (const item of raw.channels) {
    const channel = normalizeChannel(item);
    if (!channel || !OUTCOMES.has(item.outcome)) {
      return null;
    }
    channels.push({ ...channel, outcome: item.outcome, ...(item.blocked === true ? { blocked: true } : {}) });
  }
  return {
    version: QUEUE_VERSION,
    id: raw.id,
    userId: readUserId(raw),
    createdAt: raw.createdAt,
    finishedAt: raw.finishedAt,
    channels,
  };
}

/**
 * Validates stored history. Unreadable entries are dropped; `dropped` says how many.
 *
 * @param {any} raw
 * @returns {{ entries: HistoryEntry[], dropped: number }}  entries newest first.
 */
export function parseHistory(raw) {
  if (raw === null || raw === undefined) {
    return { entries: [], dropped: 0 };
  }
  if (!Array.isArray(raw)) {
    return { entries: [], dropped: 1 };
  }
  const entries = [];
  let dropped = 0;
  for (const item of raw) {
    const entry = parseHistoryEntry(item);
    if (entry) {
      entries.push(entry);
    } else {
      dropped += 1;
    }
  }
  // Two tabs finishing the same queue can each save it; keep the newest copy of each id.
  const seen = new Set();
  const unique = sortHistory(entries).filter((entry) => {
    if (seen.has(entry.id)) {
      return false;
    }
    seen.add(entry.id);
    return true;
  });
  return { entries: unique, dropped };
}

/**
 * The text of a history file, for the user to keep outside this browser.
 *
 * @param {HistoryEntry[]} entries
 * @param {{ userId: string, now: Date }} options  Only this account's entries are included.
 * @returns {string}
 */
export function buildHistoryFile(entries, { userId, now }) {
  const own = entries.filter((entry) => belongsTo(entry, userId));
  return `${JSON.stringify({ ...HISTORY_FILE, exportedAt: now.toISOString(), entries: own }, null, 2)}\n`;
}

/**
 * @param {string} login
 * @param {Date} now
 * @returns {string}  Dated in the user's time zone, so it matches the day they saved it.
 */
export function historyFileName(login, now) {
  const two = (n) => String(n).padStart(2, '0');
  return `ink-sweep-history-${login}-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}.json`;
}

/**
 * Reads a history file the user picked. It may have been edited or come from somewhere else, so
 * every entry is validated.
 *
 * @param {string} text
 * @param {string} userId
 * @returns {{ entries: HistoryEntry[], dropped: number, foreign: number }}  `dropped` entries were
 *   unreadable; `foreign` ones belong to another Twitch account. Neither is in `entries`.
 * @throws {Error} when the text is not a history file. The message is for the user.
 */
export function parseHistoryFile(text, userId) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = null;
  }
  if (!isObject(raw) || raw.app !== HISTORY_FILE.app || raw.type !== HISTORY_FILE.type || !Array.isArray(raw.entries)) {
    throw new Error('That file isn\'t an Ink Sweep history export.');
  }
  if (raw.version !== HISTORY_FILE.version) {
    throw new Error('That file was made by a different version of Ink Sweep. Reload the page and try again.');
  }
  const { entries, dropped } = parseHistory(raw.entries);
  // A malformed id would make Twitch reject every later block list request that includes it.
  const readable = entries.filter((entry) => entry.channels.every((ch) => /^\d+$/.test(ch.id)));
  const own = readable.filter((entry) => belongsTo(entry, userId));
  return {
    entries: own,
    dropped: dropped + entries.length - readable.length,
    foreign: readable.length - own.length,
  };
}

/**
 * Adds imported entries. An entry already in history keeps its current copy, which may be newer
 * than the file.
 *
 * @param {HistoryEntry[]} entries
 * @param {HistoryEntry[]} imported
 * @returns {{ entries: HistoryEntry[], added: number }}
 */
export function mergeHistory(entries, imported) {
  const have = new Set(entries.map((entry) => entry.id));
  const fresh = imported.filter((entry) => !have.has(entry.id));
  return { entries: sortHistory([...entries, ...fresh]), added: fresh.length };
}

/**
 * @param {HistoryEntry[]} entries
 * @returns {HistoryEntry[]}  A copy, newest finishedAt first.
 */
export function sortHistory(entries) {
  return entries.slice().sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));
}

/**
 * @param {HistoryEntry[]} entries
 * @param {HistoryEntry} entry
 * @returns {HistoryEntry[]}  Replaces an entry with the same id, then sorts newest first.
 */
export function addHistoryEntry(entries, entry) {
  return sortHistory([entry, ...entries.filter((e) => e.id !== entry.id)]);
}

/**
 * @param {HistoryEntry[]} entries
 * @param {string} entryId
 * @returns {HistoryEntry[]}
 */
export function removeHistoryEntry(entries, entryId) {
  return entries.filter((e) => e.id !== entryId);
}

/**
 * Marks a skipped channel in a saved queue as unfollowed, for a follow check that confirmed the
 * unfollow after the queue was already finished or replaced.
 *
 * @param {HistoryEntry[]} entries
 * @param {string} entryId  The queue id the check started under.
 * @param {string} channelId
 * @returns {{ entries: HistoryEntry[], changed: boolean }}
 */
export function markHistoryUnfollowed(entries, entryId, channelId) {
  let changed = false;
  const next = entries.map((entry) => {
    if (entry.id !== entryId) {
      return entry;
    }
    const channels = entry.channels.map((ch) => {
      if (ch.id !== channelId || ch.outcome !== OUTCOME.skipped) {
        return ch;
      }
      changed = true;
      return { ...ch, outcome: OUTCOME.unfollowed };
    });
    return changed ? { ...entry, channels } : entry;
  });
  return { entries: changed ? next : entries, changed };
}

/**
 * Records which channels are blocked now, in every history entry of one account.
 *
 * @param {HistoryEntry[]} entries
 * @param {string} userId
 * @param {Map<string, boolean>} blocked  Channel id to blocked or not; other channels are untouched.
 * @returns {{ entries: HistoryEntry[], changed: boolean }}
 */
export function setHistoryBlocked(entries, userId, blocked) {
  let changed = false;
  const next = entries.map((entry) => {
    if (!belongsTo(entry, userId)) {
      return entry;
    }
    let touched = false;
    const channels = entry.channels.map((ch) => {
      const now = blocked.get(ch.id);
      if (now === undefined || now === Boolean(ch.blocked)) {
        return ch;
      }
      touched = true;
      const { blocked: _old, ...rest } = ch;
      return now ? { ...rest, blocked: true } : rest;
    });
    changed ||= touched;
    return touched ? { ...entry, channels } : entry;
  });
  return { entries: changed ? next : entries, changed };
}

/**
 * @param {{ channels: Array<{ outcome: string, blocked?: boolean }> }} entry
 * @returns {{ unfollowed: number, skipped: number, blocked: number }}
 */
export function historyCounts(entry) {
  let unfollowed = 0;
  let blocked = 0;
  for (const ch of entry.channels) {
    if (ch.outcome === OUTCOME.unfollowed) unfollowed += 1;
    if (ch.blocked) blocked += 1;
  }
  return { unfollowed, skipped: entry.channels.length - unfollowed, blocked };
}

/**
 * Finds channels across every queue in history. A channel that went through several queues is
 * returned once, as their most recent record, so the outcome and login are the latest known. Older
 * records still count for matching, so a renamed channel can be found under their old name.
 *
 * @param {HistoryEntry[]} entries
 * @param {string} query  Matched against display name and login, ignoring case and outer spaces.
 * @returns {Array<HistoryChannel & { finishedAt: string }>}  Newest first; empty for a blank query.
 */
export function searchHistory(entries, query) {
  const q = query.trim().toLowerCase();
  if (!q) {
    return [];
  }
  const latest = new Map();
  const matched = new Set();
  for (const entry of sortHistory(entries)) {
    for (const ch of entry.channels) {
      if (!latest.has(ch.id)) {
        latest.set(ch.id, { ...ch, finishedAt: entry.finishedAt });
      }
      if (ch.displayName.toLowerCase().includes(q) || ch.login.toLowerCase().includes(q)) {
        matched.add(ch.id);
      }
    }
  }
  return [...latest.values()].filter((ch) => matched.has(ch.id));
}
