import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateOrderAmounts, validateDeliveryDetails } from './orderHelpers.js';

test('applies free shipping and no discounts', () => {
  const smallOrder = calculateOrderAmounts(1500);
  assert.deepEqual(smallOrder, {
    cleanCode: '',
    discountAmount: 0,
    shippingAmount: 0,
    total: 1500,
  });

  const largeOrder = calculateOrderAmounts(2500);
  assert.deepEqual(largeOrder, {
    cleanCode: '',
    discountAmount: 0,
    shippingAmount: 0,
    total: 2500,
  });
});

test('validates required delivery fields and non-empty cart', () => {
  assert.throws(
    () =>
      validateDeliveryDetails({
        customerName: 'Aisha',
        email: 'aisha@example.com',
        phone: '9999999999',
        address: '',
        city: 'Mumbai',
        items: [{ productId: 1, qty: 1 }],
      }),
    /complete all delivery fields/
  );

  assert.throws(
    () =>
      validateDeliveryDetails({
        customerName: 'Aisha',
        email: 'aisha@example.com',
        phone: '9999999999',
        address: '12 Rose Lane',
        city: 'Mumbai',
        items: [],
      }),
    /shopping bag is empty/
  );
});
