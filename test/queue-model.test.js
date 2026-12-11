import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OUTCOME,
  STATUS,
  addChannels,
  addHistoryEntry,
  buildHistoryEntry,
  channelUrl,
  createQueue,
  currentChannel,
  hasActivity,
  historyCounts,
  isFinished,
  isStillFollowed,
  markDone,
  markOpened,
  markSkipped,
  normalizeChannels,
  parseHistory,
  parseQueue,
  progress,
  removeHistoryEntry,
} from '../js/views/queue-model.js';
import { KEYS } from '../js/storage.js';
import { memoryAppStorage } from './helpers.js';

const NOW = new Date('2026-12-11T12:00:00Z');

function ch(n) {
  return {
    id: String(n),
    login: `chan_${n}`,
    displayName: `Chan ${n}`,
    profileImageUrl: `https://static-cdn.jtvnw.net/u/${n}.png`,
  };
}

function newQueue(count = 3) {
  return createQueue(Array.from({ length: count }, (_, i) => ch(i + 1)), { id: 'q1', now: NOW });
}

test('createQueue marks every channel pending and starts at the first', () => {
  const q = newQueue();
  assert.equal(q.id, 'q1');
  assert.equal(q.createdAt, NOW.toISOString());
  assert.equal(q.openedId, null);
  assert.deepEqual(q.channels.map((c) => c.status), ['pending', 'pending', 'pending']);
  assert.equal(currentChannel(q).id, '1');
  assert.deepEqual(progress(q), { position: 1, total: 3, done: 0, skipped: 0, pending: 3 });
});

test('normalizeChannels drops invalid entries and duplicates', () => {
  const out = normalizeChannels([
    ch(1),
    ch(1),
    { id: '2', login: 'bad login/../x' },
    { id: '', login: 'x' },
    null,
    'nope',
    { id: '3', login: 'three', profileImageUrl: 'javascript:alert(1)' },
  ]);
  assert.deepEqual(out, [
    ch(1),
    { id: '3', login: 'three', displayName: 'three', profileImageUrl: '' },
  ]);
  assert.deepEqual(normalizeChannels(undefined), []);
});

test('channelUrl builds the Twitch channel link', () => {
  assert.equal(channelUrl('some_user'), 'https://www.twitch.tv/some_user');
});

test('markDone advances to the next pending channel and clears openedId', () => {
  let q = markOpened(newQueue(), '1');
  assert.equal(q.openedId, '1');
  q = markDone(q, '1');
  assert.equal(q.channels[0].status, STATUS.done);
  assert.equal(q.openedId, null);
  assert.equal(currentChannel(q).id, '2');
  assert.deepEqual(progress(q), { position: 2, total: 3, done: 1, skipped: 0, pending: 2 });
});

test('markSkipped advances and does not touch other channels', () => {
  const q = markSkipped(newQueue(), '1');
  assert.equal(q.channels[0].status, STATUS.skipped);
  assert.equal(currentChannel(q).id, '2');
});

test('a late result cannot overwrite a settled channel', () => {
  const skipped = markSkipped(newQueue(), '1');
  assert.equal(markDone(skipped, '1'), skipped);
  assert.equal(markDone(skipped, 'unknown'), skipped);
});

test('transitions do not mutate the input queue', () => {
  const q = newQueue();
  const snapshot = structuredClone(q);
  markDone(q, '1');
  markSkipped(q, '2');
  markOpened(q, '3');
  addChannels(q, [ch(9)]);
  assert.deepEqual(q, snapshot);
});

test('isFinished once every channel is done or skipped', () => {
  let q = newQueue(2);
  assert.equal(isFinished(q), false);
  q = markDone(q, '1');
  q = markSkipped(q, '2');
  assert.equal(isFinished(q), true);
  assert.equal(currentChannel(q), null);
  assert.deepEqual(progress(q), { position: 2, total: 2, done: 1, skipped: 1, pending: 0 });
});

test('addChannels appends only new channels', () => {
  const q = markDone(newQueue(2), '1');
  const { queue, added } = addChannels(q, [ch(1), ch(2), ch(3)]);
  assert.equal(added, 1);
  assert.deepEqual(queue.channels.map((c) => [c.id, c.status]), [
    ['1', 'done'],
    ['2', 'pending'],
    ['3', 'pending'],
  ]);
  assert.equal(currentChannel(queue).id, '2');
});

test('isStillFollowed reads the broadcaster_id check', () => {
  assert.equal(isStillFollowed({ data: [] }, '5'), false);
  assert.equal(isStillFollowed({ data: [{ broadcaster_id: '5' }] }, '5'), true);
  assert.equal(isStillFollowed({ data: [{ broadcaster_id: '6' }] }, '5'), false);
  assert.throws(() => isStillFollowed({}, '5'));
  assert.throws(() => isStillFollowed(null, '5'));
});

test('a queue survives a storage round trip and resumes at the same channel', () => {
  const { storage } = memoryAppStorage();
  let q = markOpened(markDone(newQueue(4), '1'), '2');
  storage.set(KEYS.queue, q);
  const resumed = parseQueue(storage.get(KEYS.queue));
  assert.deepEqual(resumed, q);
  assert.equal(currentChannel(resumed).id, '2');
  assert.equal(resumed.openedId, '2');
});

test('parseQueue drops an openedId that is not the pending channel', () => {
  const q = { ...markDone(newQueue(), '1'), openedId: '1' };
  assert.equal(parseQueue(q).openedId, null);
});

test('parseQueue rejects corrupt data', () => {
  const good = newQueue();
  const bad = [
    null,
    'queue',
    [],
    { ...good, version: 99 },
    { ...good, id: 5 },
    { ...good, createdAt: 'not a date' },
    { ...good, channels: [] },
    { ...good, channels: 'x' },
    { ...good, channels: [{ ...good.channels[0], status: 'weird' }] },
    { ...good, channels: [{ ...good.channels[0], login: 'bad/login' }] },
    { ...good, channels: [good.channels[0], good.channels[0]] },
  ];
  for (const value of bad) {
    assert.throws(() => parseQueue(value), undefined, JSON.stringify(value));
  }
});

test('buildHistoryEntry records outcomes, with unreached channels as skipped', () => {
  const later = new Date('2026-12-11T13:00:00Z');
  const q = markSkipped(markDone(newQueue(3), '1'), '2');
  const entry = buildHistoryEntry(q, { now: later });
  assert.deepEqual(entry, {
    version: 1,
    id: 'q1',
    createdAt: NOW.toISOString(),
    finishedAt: later.toISOString(),
    channels: [
      { ...ch(1), outcome: OUTCOME.unfollowed },
      { ...ch(2), outcome: OUTCOME.skipped },
      { ...ch(3), outcome: OUTCOME.skipped },
    ],
  });
  assert.deepEqual(historyCounts(entry), { unfollowed: 1, skipped: 2 });
});

test('hasActivity is false until a channel is handled', () => {
  assert.equal(hasActivity(newQueue()), false);
  assert.equal(hasActivity(markSkipped(newQueue(), '2')), true);
});

function entry(id, finishedAt) {
  return { ...buildHistoryEntry(newQueue(1), { now: new Date(finishedAt) }), id };
}

test('addHistoryEntry keeps newest first and replaces a repeated id', () => {
  let h = [];
  h = addHistoryEntry(h, entry('a', '2026-12-01T00:00:00Z'));
  h = addHistoryEntry(h, entry('b', '2026-12-03T00:00:00Z'));
  h = addHistoryEntry(h, entry('c', '2026-12-02T00:00:00Z'));
  assert.deepEqual(h.map((e) => e.id), ['b', 'c', 'a']);
  h = addHistoryEntry(h, entry('a', '2026-12-04T00:00:00Z'));
  assert.deepEqual(h.map((e) => e.id), ['a', 'b', 'c']);
});

test('removeHistoryEntry deletes one entry', () => {
  const h = [entry('a', '2026-12-01T00:00:00Z'), entry('b', '2026-12-02T00:00:00Z')];
  assert.deepEqual(removeHistoryEntry(h, 'a').map((e) => e.id), ['b']);
  assert.equal(h.length, 2);
});

test('parseHistory sorts, keeps good entries, and counts unreadable ones', () => {
  const a = entry('a', '2026-12-01T00:00:00Z');
  const b = entry('b', '2026-12-02T00:00:00Z');
  const broken = { ...entry('x', '2026-12-05T00:00:00Z'), channels: [{ id: '1', login: 'ok', outcome: 'gone' }] };
  const { entries, dropped } = parseHistory([a, 'junk', broken, b, { id: 'y' }]);
  assert.deepEqual(entries.map((e) => e.id), ['b', 'a']);
  assert.equal(dropped, 3);
});

test('parseHistory treats missing as empty and a non-array as fully corrupt', () => {
  assert.deepEqual(parseHistory(null), { entries: [], dropped: 0 });
  assert.deepEqual(parseHistory(undefined), { entries: [], dropped: 0 });
  assert.deepEqual(parseHistory({ not: 'a list' }), { entries: [], dropped: 1 });
});

test('history survives a storage round trip', () => {
  const { storage } = memoryAppStorage();
  const h = [entry('a', '2026-12-01T00:00:00Z')];
  storage.set(KEYS.history, h);
  assert.deepEqual(parseHistory(storage.get(KEYS.history)).entries, h);
});
