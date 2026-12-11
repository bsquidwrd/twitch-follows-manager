import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PREFIX, createStorage } from '../js/storage.js';
import { MemoryStorage, memoryAppStorage } from './helpers.js';

test('keys are namespaced and values round-trip as JSON', () => {
  const { backend, storage } = memoryAppStorage();
  assert.equal(storage.set('queue', { ids: ['1', '2'] }), true);
  assert.equal(backend.getItem(`${PREFIX}queue`), '{"ids":["1","2"]}');
  assert.deepEqual(storage.get('queue'), { ids: ['1', '2'] });
});

test('get returns the fallback for missing or corrupt values', () => {
  const { backend, storage } = memoryAppStorage();
  assert.equal(storage.get('missing'), null);
  assert.deepEqual(storage.get('missing', []), []);
  backend.setItem(`${PREFIX}bad`, '{not json');
  assert.equal(storage.get('bad', 'fallback'), 'fallback');
});

test('clearAll removes only app keys', () => {
  const { backend, storage } = memoryAppStorage();
  storage.set('auth', { a: 1 });
  storage.set('history', []);
  backend.setItem('other-app:thing', 'keep');
  backend.setItem('inksweepish', 'keep');
  assert.deepEqual(storage.keys().sort(), ['auth', 'history']);

  assert.equal(storage.clearAll(), true);
  assert.deepEqual(storage.keys(), []);
  assert.equal(backend.getItem('other-app:thing'), 'keep');
  assert.equal(backend.getItem('inksweepish'), 'keep');
});

test('a throwing or missing backend never throws to the caller', () => {
  const throwing = new MemoryStorage();
  throwing.setItem = () => {
    throw new Error('QuotaExceededError');
  };
  throwing.getItem = () => {
    throw new Error('SecurityError');
  };
  const storage = createStorage(() => throwing);
  assert.equal(storage.set('x', 1), false);
  assert.equal(storage.get('x', 'fallback'), 'fallback');

  const missing = createStorage(() => undefined);
  assert.equal(missing.set('x', 1), false);
  assert.equal(missing.get('x', 7), 7);
  assert.equal(missing.remove('x'), false);
  assert.equal(missing.clearAll(), false);
  assert.deepEqual(missing.keys(), []);

  const accessorThrows = createStorage(() => {
    throw new Error('blocked');
  });
  assert.equal(accessorThrows.get('x', 1), 1);
});
