import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BLOCK,
  OUTCOME,
  STATUS,
  addChannels,
  addHistoryEntry,
  buildHistoryEntry,
  buildHistoryFile,
  channelUrl,
  confirmUnfollowed,
  createCheckGate,
  belongsTo,
  createQueue,
  currentChannel,
  hasActivity,
  historyCounts,
  historyFileName,
  isCurrent,
  isFinished,
  isStillFollowed,
  markHistoryUnfollowed,
  markDone,
  markOpened,
  markSkipped,
  mergeHistory,
  normalizeChannels,
  parseHistory,
  parseHistoryFile,
  parseQueue,
  parseQueueText,
  parseStoredQueue,
  progress,
  queueTabLabel,
  removeHistoryEntry,
  isAuto,
  needsUnblock,
  searchHistory,
  setBlock,
  setHistoryBlocked,
  toManual,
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
    userId: null,
    createdAt: NOW.toISOString(),
    finishedAt: later.toISOString(),
    channels: [
      { ...ch(1), outcome: OUTCOME.unfollowed },
      { ...ch(2), outcome: OUTCOME.skipped },
      { ...ch(3), outcome: OUTCOME.skipped },
    ],
  });
  assert.deepEqual(historyCounts(entry), { unfollowed: 1, skipped: 2, blocked: 0 });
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

test('queueTabLabel shows progress while a queue runs, otherwise the selected count', () => {
  assert.equal(queueTabLabel(null, 0), 'Queue');
  assert.equal(queueTabLabel(null, 5), 'Queue (5)');
  assert.equal(queueTabLabel(newQueue(3), 0), 'Queue (1 of 3)');
  assert.equal(queueTabLabel(markSkipped(newQueue(3), '1'), 4), 'Queue (2 of 3)');
});

// Follow check settling after the queue changed.

test('confirmUnfollowed marks a pending channel done and moves on', () => {
  const q = markOpened(newQueue(), '1');
  const { queue: next, outcome } = confirmUnfollowed(q, '1');
  assert.equal(outcome, 'done');
  assert.equal(next.channels[0].status, STATUS.done);
  assert.equal(next.openedId, null);
  assert.equal(currentChannel(next).id, '2');
});

test('confirmUnfollowed upgrades a channel skipped while the check ran', () => {
  const skipped = markSkipped(newQueue(), '1');
  const { queue: next, outcome } = confirmUnfollowed(skipped, '1');
  assert.equal(outcome, 'upgraded');
  assert.equal(next.channels[0].status, STATUS.done);
  assert.equal(currentChannel(next).id, '2', 'the current channel does not change');
  assert.deepEqual(progress(next), { position: 2, total: 3, done: 1, skipped: 0, pending: 2 });
  // History written later records the unfollow.
  const entry = buildHistoryEntry(markSkipped(markSkipped(next, '2'), '3'), { now: NOW });
  assert.equal(entry.channels[0].outcome, OUTCOME.unfollowed);
});

test('confirmUnfollowed leaves a done channel alone and reports a missing one as absent', () => {
  const done = markDone(newQueue(), '1');
  assert.equal(confirmUnfollowed(done, '1').outcome, 'unchanged');
  assert.equal(confirmUnfollowed(done, '1').queue, done);
  assert.deepEqual(confirmUnfollowed(null, '1'), { queue: null, outcome: 'absent' });
  const replaced = createQueue([ch(7)], { id: 'q2', now: NOW });
  const result = confirmUnfollowed(replaced, '1');
  assert.equal(result.outcome, 'absent');
  assert.equal(result.queue, replaced);
});

test('isCurrent is false once the checked channel was skipped or the queue is gone', () => {
  const q = newQueue();
  assert.equal(isCurrent(q, '1'), true);
  assert.equal(isCurrent(markSkipped(q, '1'), '1'), false);
  assert.equal(isCurrent(null, '1'), false);
});

test('markHistoryUnfollowed upgrades a skipped channel in the matching entry only', () => {
  const q = markSkipped(markSkipped(newQueue(2), '1'), '2');
  const entries = [buildHistoryEntry(q, { now: NOW }), { ...buildHistoryEntry(q, { now: NOW }), id: 'other' }];
  const { entries: next, changed } = markHistoryUnfollowed(entries, 'q1', '1');
  assert.equal(changed, true);
  assert.equal(next[0].channels[0].outcome, OUTCOME.unfollowed);
  assert.equal(next[0].channels[1].outcome, OUTCOME.skipped);
  assert.equal(next[1], entries[1]);
  const again = markHistoryUnfollowed(next, 'q1', '1');
  assert.equal(again.changed, false);
  assert.equal(again.entries, next);
});

// Per-channel check tracking.

test('a running check for one channel does not block the next channel', () => {
  const gate = createCheckGate({ minIntervalMs: 3000 });
  assert.equal(gate.tryStart('A', { manual: true, now: 0 }), true);
  // A is skipped while its check runs; B's automatic check starts right away.
  assert.equal(gate.tryStart('B', { now: 100 }), true);
  assert.equal(gate.tryStart('A', { manual: true, now: 200 }), false, 'no overlapping checks of A');
  gate.finish('A');
  assert.equal(gate.isRunning('A'), false);
  assert.equal(gate.isRunning('B'), true);
});

test('automatic checks are rate limited per channel; manual checks are not', () => {
  const gate = createCheckGate({ minIntervalMs: 3000 });
  assert.equal(gate.tryStart('A', { now: 0 }), true);
  gate.finish('A');
  assert.equal(gate.tryStart('A', { now: 1000 }), false);
  assert.equal(gate.tryStart('B', { now: 1000 }), true, 'another channel is not held back');
  gate.finish('B');
  assert.equal(gate.tryStart('A', { manual: true, now: 1000 }), true);
  gate.finish('A');
  assert.equal(gate.tryStart('A', { now: 3000 }), true);
});

// Second tab.

test('a queue another tab saved is re-parsed from the storage event text', () => {
  const q = markOpened(markDone(newQueue(), '1'), '2');
  const { storage, backend } = memoryAppStorage();
  storage.set(KEYS.queue, q);
  const parsed = parseQueueText(backend.getItem('inksweep:queue'));
  assert.equal(parsed.error, false);
  assert.deepEqual(parsed.queue, q);
  assert.equal(currentChannel(parsed.queue).id, '2');
  assert.equal(parsed.queue.openedId, '2');
});

test('parseQueueText and parseStoredQueue tell a removed key from an unreadable one', () => {
  assert.deepEqual(parseQueueText(null), { queue: null, error: false });
  assert.deepEqual(parseQueueText('{not json'), { queue: null, error: true });
  assert.deepEqual(parseQueueText(JSON.stringify({ version: 1 })), { queue: null, error: true });
  assert.deepEqual(parseStoredQueue(undefined), { queue: null, error: false });
  assert.deepEqual(parseStoredQueue({ version: 99 }), { queue: null, error: true });
  assert.deepEqual(parseStoredQueue(newQueue()).queue, newQueue());
});

test('parseHistory keeps one entry per id, the newest', () => {
  const q = markSkipped(newQueue(1), '1');
  const older = buildHistoryEntry(q, { now: new Date('2026-12-10T00:00:00Z') });
  const newer = buildHistoryEntry(markDone(newQueue(1), '1'), { now: NOW });
  const other = { ...older, id: 'q2' };
  const { entries, dropped } = parseHistory([older, other, newer]);
  assert.equal(dropped, 0);
  assert.deepEqual(entries.map((e) => [e.id, e.finishedAt]), [
    ['q1', NOW.toISOString()],
    ['q2', older.finishedAt],
  ]);
});

test('queues and history entries remember which account they belong to', () => {
  const q = createQueue([ch(1)], { id: 'q1', now: NOW, userId: 'u1' });
  assert.equal(q.userId, 'u1');
  const stored = parseQueue(JSON.parse(JSON.stringify(q)));
  assert.equal(stored.userId, 'u1');
  assert.equal(belongsTo(stored, 'u1'), true);
  assert.equal(belongsTo(stored, 'u2'), false);
  const entry = buildHistoryEntry(markDone(stored, '1'), { now: NOW });
  assert.equal(entry.userId, 'u1');
  assert.equal(belongsTo(entry, 'u2'), false);
  // Anything stored without an account is never treated as the signed-in user's.
  assert.equal(belongsTo(createQueue([ch(1)], { id: 'q2', now: NOW }), 'u1'), false);
  assert.equal(belongsTo(null, 'u1'), false);
});

function historyEntry(id, finishedAt, channels) {
  return { version: 1, id, userId: 'u1', createdAt: finishedAt, finishedAt, channels };
}

test('searchHistory matches display name or login, ignoring case and outer spaces', () => {
  const entries = [
    historyEntry('q1', '2026-12-01T00:00:00Z', [
      { ...ch(1), displayName: '\u30b2\u30fc\u30e0', login: 'game_one', outcome: OUTCOME.unfollowed },
      { ...ch(2), displayName: 'Other', login: 'other', outcome: OUTCOME.skipped },
    ]),
  ];
  const ids = (query) => searchHistory(entries, query).map((c) => c.id);
  assert.deepEqual(ids('  GAME_ '), ['1']);
  assert.deepEqual(ids('\u30b2\u30fc'), ['1']);
  assert.deepEqual(ids('oth'), ['2']);
  assert.deepEqual(ids('nobody'), []);
  assert.deepEqual(ids('   '), []);
});

test('searchHistory returns each channel once, as their latest record, newest first', () => {
  const older = historyEntry('q1', '2026-11-01T00:00:00Z', [
    { ...ch(1), login: 'old_name', displayName: 'Old_Name', outcome: OUTCOME.unfollowed },
    { ...ch(2), login: 'name_two', displayName: 'Name_Two', outcome: OUTCOME.unfollowed },
  ]);
  const newer = historyEntry('q2', '2026-12-01T00:00:00Z', [
    { ...ch(1), login: 'renamed', displayName: 'Renamed', outcome: OUTCOME.skipped },
  ]);
  const results = searchHistory([older, newer], 'name');
  assert.deepEqual(results.map((c) => [c.id, c.login, c.outcome, c.finishedAt]), [
    ['1', 'renamed', OUTCOME.skipped, newer.finishedAt],
    ['2', 'name_two', OUTCOME.unfollowed, older.finishedAt],
  ]);
  // Found by the name they had in the older queue.
  assert.deepEqual(searchHistory([older, newer], 'old_name').map((c) => c.login), ['renamed']);
});

function autoQueue(keep = []) {
  return createQueue([ch(1), ch(2), ch(3)], { id: 'q1', now: NOW, userId: '42', auto: true, keepBlocked: new Set(keep) });
}

test('an automatic queue survives a round trip with its block state', () => {
  const q = setBlock(autoQueue(['2']), '1', BLOCK.started);
  assert.equal(isAuto(q), true);
  assert.deepEqual(parseQueue(JSON.parse(JSON.stringify(q))), q);
  assert.equal(q.channels[1].keepBlocked, true);
  assert.equal(setBlock(q, 'nope', BLOCK.started), null);
  assert.equal('block' in setBlock(q, '1', null).channels[0], false);
});

test('needsUnblock is true only for blocks the app made and should undo', () => {
  const channel = (block, keepBlocked) => ({ ...ch(1), status: 'pending', block, keepBlocked });
  assert.equal(needsUnblock(channel(BLOCK.started)), true);
  assert.equal(needsUnblock(channel(BLOCK.removed)), true);
  assert.equal(needsUnblock(channel(BLOCK.existing)), false);
  assert.equal(needsUnblock(channel(BLOCK.started, true)), false);
  assert.equal(needsUnblock(channel(undefined)), false);
  assert.equal(needsUnblock(null), false);
});

test('toManual drops the automatic mode and the keep-blocked choices', () => {
  const q = toManual(autoQueue(['2']));
  assert.equal(isAuto(q), false);
  assert.equal(q.channels.some((c) => 'keepBlocked' in c), false);
});

test('a queue ended mid-channel records what was left blocked', () => {
  const started = setBlock(autoQueue(), '1', BLOCK.started);
  assert.equal(hasActivity(autoQueue()), false);
  assert.equal(hasActivity(started), true);
  const a = buildHistoryEntry(started, { now: NOW });
  assert.deepEqual([a.channels[0].outcome, a.channels[0].blocked], ['skipped', true]);
  const b = buildHistoryEntry(setBlock(started, '1', BLOCK.removed), { now: NOW });
  assert.deepEqual([b.channels[0].outcome, b.channels[0].blocked], ['unfollowed', true]);
  assert.deepEqual(historyCounts(b), { unfollowed: 1, skipped: 2, blocked: 1 });
  assert.deepEqual(parseHistory(JSON.parse(JSON.stringify([b]))).entries, [b]);
});

test('setHistoryBlocked updates every entry of this account and no other', () => {
  const entry = (id, userId) => ({ ...buildHistoryEntry(markDone(autoQueue(), '1'), { now: NOW }), id, userId });
  const entries = [entry('a', '42'), entry('b', '42'), entry('c', '99')];
  const on = setHistoryBlocked(entries, '42', new Map([['1', true]]));
  assert.equal(on.changed, true);
  assert.deepEqual(on.entries.map((e) => e.channels[0].blocked), [true, true, undefined]);
  assert.equal(setHistoryBlocked(on.entries, '42', new Map([['1', true]])).changed, false);
  assert.deepEqual(setHistoryBlocked(on.entries, '42', new Map([['1', false]])).entries, entries);
});

function savedEntry(id, { userId = 'me', channels = [ch(1)] } = {}) {
  const queue = createQueue(channels, { id, now: NOW, userId });
  return buildHistoryEntry(setBlock(markDone(queue, '1'), '1', BLOCK.kept), { now: NOW });
}

test('an exported history file imports back unchanged, with only this account in it', () => {
  const mine = savedEntry('a');
  const text = buildHistoryFile([mine, savedEntry('b', { userId: 'other' })], { userId: 'me', now: NOW });
  assert.equal(JSON.parse(text).entries.length, 1);
  assert.deepEqual(parseHistoryFile(text, 'me'), { entries: [mine], dropped: 0, foreign: 0 });
  assert.deepEqual(parseHistoryFile(text, 'other'), { entries: [], dropped: 0, foreign: 1 });
});

test('historyFileName uses the login and the local date', () => {
  assert.equal(historyFileName('chan_1', new Date(2026, 0, 5, 23, 59)), 'ink-sweep-history-chan_1-2026-01-05.json');
});

test('parseHistoryFile rejects files that are not a readable export', () => {
  for (const text of ['', 'not json', 'null', '[]', '{}', '{"app":"ink-sweep","type":"history","version":1}']) {
    assert.throws(() => parseHistoryFile(text, 'me'), /isn't an Ink Sweep history export/);
  }
  const newer = { ...JSON.parse(buildHistoryFile([], { userId: 'me', now: NOW })), version: 2 };
  assert.throws(() => parseHistoryFile(JSON.stringify(newer), 'me'), /different version/);
});

test('parseHistoryFile drops entries with unusable channels', () => {
  const good = savedEntry('a');
  const badId = { ...good, id: 'b', channels: [{ ...good.channels[0], id: 'not-a-number' }] };
  const badLogin = { ...good, id: 'c', channels: [{ ...good.channels[0], login: '../x' }] };
  const text = buildHistoryFile([good, badId, badLogin], { userId: 'me', now: NOW });
  assert.deepEqual(parseHistoryFile(text, 'me'), { entries: [good], dropped: 2, foreign: 0 });
});

test('mergeHistory adds missing entries newest first and keeps the current copy of known ones', () => {
  const current = { ...savedEntry('a'), finishedAt: '2026-12-10T00:00:00.000Z' };
  const stale = { ...current, channels: [] };
  const older = { ...savedEntry('b'), finishedAt: '2026-12-01T00:00:00.000Z' };
  const newer = { ...savedEntry('c'), finishedAt: '2026-12-11T00:00:00.000Z' };
  const { entries, added } = mergeHistory([current], [stale, older, newer]);
  assert.equal(added, 2);
  assert.deepEqual(entries, [newer, current, older]);
});
