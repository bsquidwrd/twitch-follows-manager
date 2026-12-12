import { test } from 'node:test';
import assert from 'node:assert/strict';

import { EVENTS } from '../js/events.js';
import { createSelection } from '../js/selection.js';
import { KEYS } from '../js/storage.js';
import { memoryAppStorage } from './helpers.js';

const ch = (n) => ({ id: String(n), login: `chan_${n}`, displayName: `Chan ${n}`, profileImageUrl: '' });

function setup({ storage = memoryAppStorage().storage, userId = 'u1' } = {}) {
  storage.set(KEYS.auth, { accessToken: 'x' });
  const bus = new EventTarget();
  const controller = new AbortController();
  const seen = { changes: 0, saveFailures: 0 };
  bus.addEventListener(EVENTS.selectionChanged, () => {
    seen.changes += 1;
  });
  const selection = createSelection({
    storage,
    bus,
    userId,
    signal: controller.signal,
    onSaveFailed: () => {
      seen.saveFailures += 1;
    },
  });
  return { storage, selection, controller, seen };
}

const ids = (selection) => selection.channels().map((c) => c.id);

test('add, remove, and keepOnly change the selection, keep its order, and announce each change once', () => {
  const { selection, seen } = setup();
  selection.add([{ ...ch(2), followedAt: 'x', live: true }, ch(1)]);
  selection.add([ch(1), ch(3)]);
  assert.deepEqual(ids(selection), ['2', '1', '3']);
  assert.deepEqual(selection.channels()[0], ch(2), 'only the shared channel fields are kept');
  selection.remove(['1', 'unknown']);
  selection.keepOnly(['3', '4']);
  assert.deepEqual([...selection.ids()], ['3']);
  assert.equal(seen.changes, 4);
  selection.add([ch(3)]);
  selection.remove(['9']);
  selection.keepOnly(['3']);
  assert.equal(seen.changes, 4, 'nothing changed, so nothing is announced');
});

test('the selection survives a reload for the same account only', () => {
  const { storage, selection } = setup();
  selection.add([ch(1), ch(2)]);
  assert.deepEqual(ids(setup({ storage }).selection), ['1', '2']);

  const other = setup({ storage, userId: 'u2' });
  assert.deepEqual(ids(other.selection), []);
  other.selection.clear();
  assert.deepEqual(ids(setup({ storage }).selection), ['1', '2'], 'another account leaves it alone');
});

test('an unreadable saved selection counts as empty', () => {
  for (const value of ['nope', 3, [], { version: 99, userId: 'u1', channels: [ch(1)] }, { version: 1, userId: 'u1', channels: 'x' }]) {
    const { storage } = memoryAppStorage();
    storage.set(KEYS.selection, value);
    assert.deepEqual(ids(setup({ storage }).selection), []);
  }
});

test('clearing removes the stored key', () => {
  const { storage, selection } = setup();
  selection.add([ch(1)]);
  selection.clear();
  assert.equal(storage.keys().includes(KEYS.selection), false);
});

test('nothing is written back after Clear all or once the session ended', () => {
  const { storage, selection } = setup();
  selection.add([ch(1)]);
  storage.clearAll();
  selection.add([ch(2)]);
  assert.deepEqual(storage.keys(), []);

  const ended = setup();
  ended.controller.abort();
  ended.selection.add([ch(1)]);
  assert.equal(ended.storage.keys().includes(KEYS.selection), false);
});

test('sync takes over what another tab saved', () => {
  const { storage, selection: mine, seen } = setup();
  const { selection: other } = setup({ storage });
  other.add([ch(1), ch(2)]);
  mine.sync();
  mine.sync();
  assert.deepEqual(ids(mine), ['1', '2']);
  assert.equal(seen.changes, 1);
  other.clear();
  mine.sync();
  assert.deepEqual(ids(mine), []);
});

test('a failed save keeps the selection in memory and warns once', () => {
  const { storage } = memoryAppStorage();
  const failing = { ...storage, set: (key, value) => key !== KEYS.selection && storage.set(key, value) };
  const { selection, seen } = setup({ storage: failing });
  selection.add([ch(1)]);
  selection.add([ch(2)]);
  selection.sync();
  assert.deepEqual(ids(selection), ['1', '2']);
  assert.equal(seen.saveFailures, 1);
});
