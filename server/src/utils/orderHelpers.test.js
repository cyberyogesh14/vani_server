import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateOrderAmounts, validateDeliveryDetails, validateOrderDetails } from './orderHelpers.js';

test('applies free shipping for self-pickup and existing calculation for home delivery', () => {
  const pickupOrder = calculateOrderAmounts(1500, {
    fulfilmentMethod: 'SELF_PICKUP',
    pinCode: '136027',
  });
  assert.deepEqual(pickupOrder, {
    cleanCode: '',
    discountAmount: 0,
    shippingAmount: 0,
    total: 1500,
  });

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

test('validates required delivery fields, 6-digit PIN code, and non-empty cart', () => {
  assert.throws(
    () =>
      validateDeliveryDetails({
        customerName: 'Aisha',
        email: 'aisha@example.com',
        phone: '9999999999',
        pinCode: '400001',
        address: '',
        city: 'Mumbai',
        items: [{ productId: 1, qty: 1 }],
      }),
    /complete all delivery fields/
  );

  assert.throws(
    () =>
      validateOrderDetails({
        customerName: 'Aisha',
        email: 'aisha@example.com',
        phone: '9999999999',
        pinCode: '13602',
        address: '12 Rose Lane',
        city: 'Mumbai',
        items: [{ productId: 1, qty: 1 }],
      }),
    /6-digit PIN code/
  );

  assert.throws(
    () =>
      validateDeliveryDetails({
        customerName: 'Aisha',
        email: 'aisha@example.com',
        phone: '9999999999',
        pinCode: '400001',
        address: '12 Rose Lane',
        city: 'Mumbai',
        items: [],
      }),
    /shopping bag is empty/
  );
});

test('allows Kaithal 136027 self-pickup without delivery address and blocks home delivery bypass', () => {
  const validPickup = validateOrderDetails({
    customerName: 'Aisha',
    email: 'aisha@example.com',
    phone: '9999999999',
    pinCode: '136027',
    fulfilmentMethod: 'SELF_PICKUP',
    items: [{ productId: 1, qty: 1 }],
  });
  assert.equal(validPickup.fulfilmentMethod, 'SELF_PICKUP');
  assert.equal(validPickup.pinCode, '136027');

  assert.throws(
    () =>
      validateOrderDetails({
        customerName: 'Aisha',
        email: 'aisha@example.com',
        phone: '9999999999',
        pinCode: '136027',
        fulfilmentMethod: 'HOME_DELIVERY',
        address: 'Main Bazaar',
        city: 'Kaithal',
        items: [{ productId: 1, qty: 1 }],
      }),
    /Home delivery is not available for PIN code 136027/
  );

  assert.throws(
    () =>
      validateOrderDetails({
        customerName: 'Aisha',
        email: 'aisha@example.com',
        phone: '9999999999',
        pinCode: '136026',
        fulfilmentMethod: 'SELF_PICKUP',
        items: [{ productId: 1, qty: 1 }],
      }),
    /Self-pickup is only available for PIN code 136027/
  );
});
