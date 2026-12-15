import test from 'node:test';
import assert from 'node:assert/strict';
import { getCached, invalidateCachePrefix, setCached } from './cache.js';

test('caches values, invalidates by prefix, and expires after TTL', async () => {
  setCached('products:active', [{ id: 1 }], 50);
  setCached('products:all', [{ id: 1 }, { id: 2 }], 5000);
  setCached('other:key', 'keep', 5000);

  assert.deepEqual(getCached('products:active'), [{ id: 1 }]);

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(getCached('products:active'), null);
  assert.deepEqual(getCached('products:all'), [{ id: 1 }, { id: 2 }]);

  invalidateCachePrefix('products:');
  assert.equal(getCached('products:all'), null);
  assert.equal(getCached('other:key'), 'keep');
});