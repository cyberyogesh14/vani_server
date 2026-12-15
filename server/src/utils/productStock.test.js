import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAvailableStockForSize,
  normalizeSizeStock,
  sumSizeStock,
} from './productStock.js';

test('normalizes per-size stock and sums total accurately', () => {
  const normalized = normalizeSizeStock({
    XS: '2',
    S: 5,
    M: 8.9,
    L: -3,
    XL: 'abc',
  });

  assert.deepEqual(normalized, {
    XS: 2,
    S: 5,
    M: 8,
    L: 0,
    XL: 0,
    XXL: 0,
  });
  assert.equal(sumSizeStock(normalized), 15);
});

test('uses size-specific stock when hasSizeStock is true and total stock for legacy products', () => {
  const sizedProduct = {
    hasSizeStock: true,
    stock: 10,
    sizeStock: { XS: 0, S: 2, M: 5, L: 3, XL: 0, XXL: 0 },
  };
  assert.equal(getAvailableStockForSize(sizedProduct, 'M'), 5);
  assert.equal(getAvailableStockForSize(sizedProduct, 'XS'), 0);

  const legacyProduct = {
    hasSizeStock: false,
    stock: 24,
  };
  assert.equal(getAvailableStockForSize(legacyProduct, 'M'), 24);
  assert.equal(getAvailableStockForSize(legacyProduct, 'XS'), 24);
});
