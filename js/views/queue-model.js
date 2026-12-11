/**
 * Pure state for the unfollow queue and its history. No DOM, no storage, no network, so it runs
 * under node --test. Every function returns a new object instead of mutating its input.
 *
 * Stored shapes (KEYS.queue and KEYS.history):
 *
 *   Queue: {
 *     version: 1, id, createdAt (ISO string), openedId (channel id opened on Twitch, or null),
 *     channels: [{ id, login, displayName, profileImageUrl, status: 'pending' | 'done' | 'skipped' }]
 *   }
 *
 *   History: [{
 *     version: 1, id, createdAt, finishedAt,
 *     channels: [{ id, login, displayName, profileImageUrl, outcome: 'unfollowed' | 'skipped' }]
 *   }]  newest first
 *
 * The current channel is always the first pending one, so skipping or finishing a channel
 * advances the queue and a resumed queue lands on the same channel it left off at.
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

const STATUSES = new Set(Object.values(STATUS));
const OUTCOMES = new Set(Object.values(OUTCOME));

/** Twitch logins are letters, digits, and underscores; anything else never reaches a URL. */
const LOGIN_PATTERN = /^[A-Za-z0-9_]{1,25}$/;

/**
 * @typedef {{ id: string, login: string, displayName: string, profileImageUrl: string }} Channel
 * @typedef {Channel & { status: 'pending' | 'done' | 'skipped' }} QueueChannel
 * @typedef {{ version: number, id: string, createdAt: string, openedId: string | null,
 *   channels: QueueChannel[] }} Queue
 * @typedef {Channel & { outcome: 'unfollowed' | 'skipped' }} HistoryChannel
 * @typedef {{ version: number, id: string, createdAt: string, finishedAt: string,
 *   channels: HistoryChannel[] }} HistoryEntry
 */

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

/**
 * @param {any[]} channels
 * @param {{ id: string, now: Date }} options
 * @returns {Queue}
 */
export function createQueue(channels, { id, now }) {
  return {
    version: QUEUE_VERSION,
    id,
    createdAt: now.toISOString(),
    openedId: null,
    channels: normalizeChannels(channels).map((ch) => ({ ...ch, status: STATUS.pending })),
  };
}

/**
 * Appends channels that are not already in the queue (in any status).
 *
 * @param {Queue} queue
 * @param {any[]} channels
 * @returns {{ queue: Queue, added: number }}
 */
export function addChannels(queue, channels) {
  const have = new Set(queue.channels.map((ch) => ch.id));
  const fresh = normalizeChannels(channels).filter((ch) => !have.has(ch.id));
  return {
    queue: { ...queue, channels: [...queue.channels, ...fresh.map((ch) => ({ ...ch, status: STATUS.pending }))] },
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
    return { ...channel, status: item.status };
  });
  const openedId =
    typeof raw.openedId === 'string' && channels.some((ch) => ch.id === raw.openedId && ch.status === STATUS.pending)
      ? raw.openedId
      : null;
  return { version: QUEUE_VERSION, id: raw.id, createdAt: raw.createdAt, openedId, channels };
}

/**
 * Turns a queue into a history entry. Channels never reached (still pending, when the queue was
 * ended early) are recorded as skipped.
 *
 * @param {Queue} queue
 * @param {{ now: Date }} options
 * @returns {HistoryEntry}
 */
export function buildHistoryEntry(queue, { now }) {
  return {
    version: QUEUE_VERSION,
    id: queue.id,
    createdAt: queue.createdAt,
    finishedAt: now.toISOString(),
    channels: queue.channels.map(({ id, login, displayName, profileImageUrl, status }) => ({
      id,
      login,
      displayName,
      profileImageUrl,
      outcome: status === STATUS.done ? OUTCOME.unfollowed : OUTCOME.skipped,
    })),
  };
}

/**
 * True when the queue holds anything worth keeping in history: at least one channel the user
 * unfollowed or skipped. A queue ended before any step is just dropped.
 *
 * @param {Queue} queue
 */
export function hasActivity(queue) {
  return queue.channels.some((ch) => ch.status !== STATUS.pending);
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
    channels.push({ ...channel, outcome: item.outcome });
  }
  return { version: QUEUE_VERSION, id: raw.id, createdAt: raw.createdAt, finishedAt: raw.finishedAt, channels };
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
  return { entries: sortHistory(entries), dropped };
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
 * @param {{ channels: Array<{ outcome: string }> }} entry
 * @returns {{ unfollowed: number, skipped: number }}
 */
export function historyCounts(entry) {
  let unfollowed = 0;
  for (const ch of entry.channels) {
    if (ch.outcome === OUTCOME.unfollowed) unfollowed += 1;
  }
  return { unfollowed, skipped: entry.channels.length - unfollowed };
}
