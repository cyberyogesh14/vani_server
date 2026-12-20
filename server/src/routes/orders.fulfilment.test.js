import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { createApp } from '../index.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import AdminSecurity from '../models/AdminSecurity.js';
import Customer from '../models/Customer.js';
import RateLimitBucket from '../models/RateLimitBucket.js';
import StoreSettings from '../models/StoreSettings.js';
import VerifiedFirebaseToken from '../models/VerifiedFirebaseToken.js';
import { signCheckoutVerificationToken } from '../utils/firebaseCheckoutToken.js';

function createQueryChain(result) {
  const chain = {
    sort() {
      return chain;
    },
    limit() {
      return chain;
    },
    select() {
      return chain;
    },
    lean() {
      return Promise.resolve(result);
    },
    then(resolve, reject) {
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  return chain;
}

function makeOrderDoc(data, store) {
  const doc = {
    _id: data._id || `ord_${store.length + 1}`,
    createdAt: data.createdAt || new Date(),
    paymentVerificationHistory: [],
    ...data,
    toObject() {
      const copy = { ...this };
      delete copy.toObject;
      delete copy.save;
      return copy;
    },
    async save() {
      const idx = store.findIndex((o) => String(o._id) === String(this._id));
      if (idx >= 0) store[idx] = this;
      return this;
    },
  };
  return doc;
}

function matchesFilter(order, filter = {}) {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (Array.isArray(filter.$and)) {
    return filter.$and.every((sub) => matchesFilter(order, sub));
  }
  if (Array.isArray(filter.$or)) {
    return filter.$or.some((sub) => matchesFilter(order, sub));
  }
  for (const [key, cond] of Object.entries(filter)) {
    if (cond && typeof cond === 'object' && '$exists' in cond) {
      const exists = order[key] !== undefined;
      if (exists !== cond.$exists) return false;
      continue;
    }
    if (cond instanceof RegExp) {
      if (!cond.test(String(order[key] || ''))) return false;
      continue;
    }
    if (order[key] !== cond) return false;
  }
  return true;
}

async function withMockedServer(fn) {
  process.env.JWT_SECRET =
    process.env.JWT_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef';

  const ordersStore = [];
  const productRecord = {
    id: 1,
    name: 'Blush Rose Midi Dress',
    category: 'Dresses',
    price: 2499,
    stock: 20,
    hasSizeStock: false,
  };

  const originals = {
    orderFindOne: Order.findOne,
    orderCreate: Order.create,
    orderFind: Order.find,
    orderCountDocuments: Order.countDocuments,
    orderFindById: Order.findById,
    productFind: Product.find,
    productFindOneAndUpdate: Product.findOneAndUpdate,
    productUpdateOne: Product.updateOne,
    adminSecFindOne: AdminSecurity.findOne,
    customerFindById: Customer.findById,
    rateFindOneAndUpdate: RateLimitBucket.findOneAndUpdate,
    settingsFindOne: StoreSettings.findOne,
    settingsFindOneAndUpdate: StoreSettings.findOneAndUpdate,
    fbTokenFindOne: VerifiedFirebaseToken.findOne,
    fbTokenCreate: VerifiedFirebaseToken.create,
    fbTokenDeleteOne: VerifiedFirebaseToken.deleteOne,
  };
  let savedSettings = null;
  const usedTokenHashes = new Set();
  const checkoutProof1 = signCheckoutVerificationToken({
    phone: '9876543210',
    firebaseUid: 'fb_uid_1',
    sessionKey: 'user:cust_1',
    userId: 'cust_1',
  });
  const checkoutProof2 = signCheckoutVerificationToken({
    phone: '9876543211',
    firebaseUid: 'fb_uid_2',
    sessionKey: '',
    userId: null,
  });

  Order.findOne = (filter = {}) => {
    const found = ordersStore.find((o) => matchesFilter(o, filter)) || null;
    return createQueryChain(found);
  };
  Order.create = async (docData) => {
    const doc = makeOrderDoc(docData, ordersStore);
    ordersStore.push(doc);
    return doc;
  };
  Order.find = (filter = {}) => {
    const matched = ordersStore
      .filter((o) => matchesFilter(o, filter))
      .map((o) => o.toObject());
    let skipped = 0;
    let limited = matched.length;
    const chain = {
      sort() {
        return chain;
      },
      skip(n) {
        skipped = Number(n) || 0;
        return chain;
      },
      limit(n) {
        limited = Number(n) || matched.length;
        return chain;
      },
      lean() {
        return Promise.resolve(matched.slice(skipped, skipped + limited));
      },
      then(resolve, reject) {
        return Promise.resolve(matched.slice(skipped, skipped + limited)).then(resolve, reject);
      },
    };
    return chain;
  };
  Order.countDocuments = async (filter = {}) =>
    ordersStore.filter((o) => matchesFilter(o, filter)).length;
  Order.findById = async (id) => {
    return ordersStore.find((o) => String(o._id) === String(id)) || null;
  };

  Product.find = async () => [{ ...productRecord }];
  Product.findOneAndUpdate = async () => ({ ...productRecord });
  Product.updateOne = async () => ({ acknowledged: true });
  AdminSecurity.findOne = () => createQueryChain({ tokenVersion: 0 });
  Customer.findById = () =>
    createQueryChain({ _id: 'cust_1', tokenVersion: 0, isVerified: true });
  RateLimitBucket.findOneAndUpdate = async () => ({ count: 1, expiresAt: new Date(Date.now() + 60000) });
  StoreSettings.findOne = () => createQueryChain(savedSettings);
  StoreSettings.findOneAndUpdate = async (_q, update) => {
    savedSettings = { ...(update.$set || {}) };
    return savedSettings;
  };
  VerifiedFirebaseToken.findOne = (filter = {}) =>
    createQueryChain(usedTokenHashes.has(filter.tokenHash) ? { _id: 'used' } : null);
  VerifiedFirebaseToken.create = async (doc = {}) => {
    if (usedTokenHashes.has(doc.tokenHash)) {
      const dupErr = new Error('Duplicate key');
      dupErr.code = 11000;
      throw dupErr;
    }
    usedTokenHashes.add(doc.tokenHash);
    return doc;
  };
  VerifiedFirebaseToken.deleteOne = async (filter = {}) => {
    usedTokenHashes.delete(filter.tokenHash);
    return { acknowledged: true };
  };

  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const adminToken = jwt.sign(
    { email: 'admin@vanigarments.in', role: 'admin', tv: 0 },
    process.env.JWT_SECRET
  );
  const customerToken = jwt.sign(
    { sub: 'cust_1', email: 'aisha@example.com', name: 'Aisha', role: 'customer', tv: 0 },
    process.env.JWT_SECRET
  );

  try {
    await fn({ baseUrl, ordersStore, adminToken, customerToken, checkoutProof1, checkoutProof2 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    Order.findOne = originals.orderFindOne;
    Order.create = originals.orderCreate;
    Order.find = originals.orderFind;
    Order.countDocuments = originals.orderCountDocuments;
    Order.findById = originals.orderFindById;
    Product.find = originals.productFind;
    Product.findOneAndUpdate = originals.productFindOneAndUpdate;
    Product.updateOne = originals.productUpdateOne;
    AdminSecurity.findOne = originals.adminSecFindOne;
    Customer.findById = originals.customerFindById;
    RateLimitBucket.findOneAndUpdate = originals.rateFindOneAndUpdate;
    StoreSettings.findOne = originals.settingsFindOne;
    StoreSettings.findOneAndUpdate = originals.settingsFindOneAndUpdate;
    VerifiedFirebaseToken.findOne = originals.fbTokenFindOne;
    VerifiedFirebaseToken.create = originals.fbTokenCreate;
    VerifiedFirebaseToken.deleteOne = originals.fbTokenDeleteOne;
  }
}

test('PIN-code fulfilment end-to-end scenarios (1 through 10)', async () => {
  await withMockedServer(async ({ baseUrl, ordersStore, adminToken, customerToken, checkoutProof1, checkoutProof2 }) => {
    // Seed a legacy order without pinCode / fulfilmentMethod (Scenario 10)
    ordersStore.push({
      _id: 'ord_legacy',
      orderNumber: 'BB-LEG01',
      customerId: 'cust_1',
      customerName: 'Aisha',
      email: 'aisha@example.com',
      phone: '9876543210',
      address: '12 Rose Lane',
      city: 'Mumbai',
      paymentMethod: 'COD',
      paymentStatus: 'pending',
      subtotal: 2499,
      discountAmount: 0,
      shippingAmount: 0,
      total: 2499,
      items: [{ productId: 1, name: 'Blush Rose Midi Dress', size: 'M', price: 2499, qty: 1 }],
      status: 'delivered',
      createdAt: new Date('2026-11-01T10:00:00Z'),
      toObject() {
        const copy = { ...this };
        delete copy.toObject;
        delete copy.save;
        return copy;
      },
      async save() {
        return this;
      },
    });

    // 1. PIN 136027 -> Self Pickup only
    const check136027 = await fetch(`${baseUrl}/api/orders/check-pincode?pinCode=136027`).then((r) => r.json());
    assert.equal(check136027.fulfilmentMethod, 'SELF_PICKUP');
    assert.equal(check136027.shippingAmount, 0);
    assert.equal(
      check136027.message,
      'Great! Self-pickup is available in Kaithal. Home delivery is not available at this location.'
    );

    // 2. PIN 136027 -> Home Delivery rejected by backend
    const bypassRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Riya',
        email: 'riya@example.com',
        phone: '9876543210',
        pinCode: '136027',
        fulfilmentMethod: 'HOME_DELIVERY',
        address: 'Sector 19',
        city: 'Kaithal',
        paymentMethod: 'COD',
        items: [{ productId: 1, size: 'M', qty: 1 }],
      }),
    });
    assert.equal(bypassRes.status, 400);
    const bypassData = await bypassRes.json();
    assert.match(bypassData.error, /136027/);

    // 3. PIN 136026 -> Home Delivery (and self-pickup rejected)
    const check136026 = await fetch(`${baseUrl}/api/orders/check-pincode?pinCode=136026`).then((r) => r.json());
    assert.equal(check136026.fulfilmentMethod, 'HOME_DELIVERY');

    const selfPickupOutsideRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Riya',
        email: 'riya@example.com',
        phone: '9876543210',
        pinCode: '136026',
        fulfilmentMethod: 'SELF_PICKUP',
        paymentMethod: 'COD',
        items: [{ productId: 1, size: 'M', qty: 1 }],
      }),
    });
    assert.equal(selfPickupOutsideRes.status, 400);

    // 4. PIN 136028 -> Home Delivery
    const check136028 = await fetch(`${baseUrl}/api/orders/check-pincode?pinCode=136028`).then((r) => r.json());
    assert.equal(check136028.fulfilmentMethod, 'HOME_DELIVERY');

    // 5. Invalid PIN -> Checkout blocked
    for (const badPin of ['13602', '1360277', '13A027', '']) {
      const badCheck = await fetch(`${baseUrl}/api/orders/check-pincode?pinCode=${encodeURIComponent(badPin)}`);
      assert.equal(badCheck.status, 400);

      const badOrder = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: 'Riya',
          email: 'riya@example.com',
          phone: '9876543210',
          pinCode: badPin,
          address: 'Some Street',
          city: 'Kaithal',
          paymentMethod: 'COD',
          items: [{ productId: 1, size: 'M', qty: 1 }],
        }),
      });
      assert.equal(badOrder.status, 400);
    }

    // 6 & 7 & 9. Self-pickup -> Zero shipping even when DELIVERY_SHIPPING_FEE is configured; Delivery -> Existing/configured shipping
    process.env.DELIVERY_SHIPPING_FEE = '99';
    try {
      const pickupOrderRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `bloom_customer_token=${customerToken}`,
        },
        body: JSON.stringify({
          customerName: 'Aisha',
          email: 'aisha@example.com',
          phone: '9876543210',
          checkoutVerificationToken: checkoutProof1.token,
          pinCode: '136027',
          fulfilmentMethod: 'SELF_PICKUP',
          paymentMethod: 'COD',
          clientRequestId: 'dedupe-key-1',
          items: [{ productId: 1, size: 'M', qty: 1 }],
        }),
      });
      assert.equal(pickupOrderRes.status, 201);
      const pickupOrder = await pickupOrderRes.json();
      assert.equal(pickupOrder.fulfilmentMethod, 'SELF_PICKUP');
      assert.equal(pickupOrder.pinCode, '136027');
      assert.equal(pickupOrder.shippingAmount, 0);
      assert.equal(pickupOrder.total, 2499);
      assert.equal(pickupOrder.pickupStatus, 'Order Confirmed');
      assert.equal(pickupOrder.pickupLocation, 'Kaithal, Haryana – 136027');

      // Duplicate request with same clientRequestId returns existing order without duplicating
      const dupRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: 'Aisha',
          email: 'aisha@example.com',
          phone: '9876543210',
          checkoutVerificationToken: checkoutProof1.token,
          pinCode: '136027',
          fulfilmentMethod: 'SELF_PICKUP',
          paymentMethod: 'COD',
          clientRequestId: 'dedupe-key-1',
          items: [{ productId: 1, size: 'M', qty: 1 }],
        }),
      });
      assert.equal(dupRes.status, 200);
      const dupOrder = await dupRes.json();
      assert.equal(dupOrder.orderNumber, pickupOrder.orderNumber);

      // Delivery order (136026) uses delivery shipping calculation & UPI flow
      const deliveryOrderRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: 'Meera',
          email: 'meera@example.com',
          phone: '9876543211',
          checkoutVerificationToken: checkoutProof2.token,
          pinCode: '136026',
          fulfilmentMethod: 'HOME_DELIVERY',
          address: '45 Model Town',
          city: 'Pehowa',
          paymentMethod: 'UPI',
          transactionId: 'UTR1234567890',
          items: [{ productId: 1, size: 'M', qty: 1 }],
        }),
      });
      assert.equal(deliveryOrderRes.status, 201);
      const deliveryOrder = await deliveryOrderRes.json();
      assert.equal(deliveryOrder.fulfilmentMethod, 'HOME_DELIVERY');
      assert.equal(deliveryOrder.pinCode, '136026');
      assert.equal(deliveryOrder.shippingAmount, 99);
      assert.equal(deliveryOrder.total, 2598);
      assert.equal(deliveryOrder.pickupStatus, '');
    } finally {
      delete process.env.DELIVERY_SHIPPING_FEE;
    }

    // 8. Admin can filter & manage both order types
    const adminCookie = `bloom_admin_token=${adminToken}`;
    const pickupList = await fetch(`${baseUrl}/api/orders?fulfilmentMethod=SELF_PICKUP`, {
      headers: { Cookie: adminCookie },
    }).then((r) => r.json());
    assert.equal(pickupList.length, 1);
    assert.equal(pickupList[0].pinCode, '136027');

    const deliveryList = await fetch(`${baseUrl}/api/orders?fulfilmentMethod=HOME_DELIVERY`, {
      headers: { Cookie: adminCookie },
    }).then((r) => r.json());
    assert.equal(deliveryList.length, 2); // 1 new + 1 legacy

    const pickupId = pickupList[0]._id;
    const deliveryId = deliveryList.find((o) => o.pinCode === '136026')._id;

    // Self-pickup order cannot be marked shipped or switched to HOME_DELIVERY while PIN is 136027
    const shipPickupRes = await fetch(`${baseUrl}/api/orders/${pickupId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ status: 'shipped' }),
    });
    assert.equal(shipPickupRes.status, 400);

    const switchMethodRes = await fetch(`${baseUrl}/api/orders/${pickupId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ pinCode: '136027', fulfilmentMethod: 'HOME_DELIVERY', address: 'Main Rd', city: 'Kaithal' }),
    });
    assert.equal(switchMethodRes.status, 400);

    // Admin can configure store pickup settings
    const settingsRes = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        storeName: 'Vani Garments',
        pickupLocation: 'Kaithal, Haryana – 136027',
        pickupAddress: 'Shop 14, Pehowa Chowk, Kaithal',
        pickupInstructions: 'Show order number at billing counter.',
      }),
    });
    assert.equal(settingsRes.status, 200);
    const updatedSettings = await settingsRes.json();
    assert.equal(updatedSettings.pickupAddress, 'Shop 14, Pehowa Chowk, Kaithal');

    // Update pickup status through workflow
    for (const nextPickupStatus of ['Preparing', 'Ready for Pickup', 'Picked Up']) {
      const upd = await fetch(`${baseUrl}/api/orders/${pickupId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ pickupStatus: nextPickupStatus }),
      });
      assert.equal(upd.status, 200);
      const body = await upd.json();
      assert.equal(body.pickupStatus, nextPickupStatus);
      assert.equal(body.status, nextPickupStatus === 'Picked Up' ? 'delivered' : 'confirmed');
    }

    // Verify UPI delivery order then ship it
    const verifyRes = await fetch(`${baseUrl}/api/orders/${deliveryId}/payment/verify`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie },
    });
    assert.equal(verifyRes.status, 200);

    const shipDeliveryRes = await fetch(`${baseUrl}/api/orders/${deliveryId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ status: 'shipped' }),
    });
    assert.equal(shipDeliveryRes.status, 200);
    const shippedDelivery = await shipDeliveryRes.json();
    assert.equal(shippedDelivery.status, 'shipped');

    // 10. Customer order history returns both legacy & new self-pickup orders
    const custOrdersRes = await fetch(`${baseUrl}/api/auth/customer/orders`, {
      headers: { Cookie: `bloom_customer_token=${customerToken}` },
    });
    assert.equal(custOrdersRes.status, 200);
    const custOrders = await custOrdersRes.json();
    assert.equal(custOrders.length, 2);
    assert.ok(custOrders.some((o) => o.orderNumber === 'BB-LEG01'));
    assert.ok(custOrders.some((o) => o.fulfilmentMethod === 'SELF_PICKUP' && o.pinCode === '136027'));

    // 11. Security & input hardening checks (NaN qty, query operator injection, non-string body, pagination)
    const nanQtyRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Meera',
        email: 'meera@example.com',
        phone: '9876543211',
        pinCode: '136026',
        address: '45 Model Town',
        city: 'Pehowa',
        paymentMethod: 'COD',
        items: [{ productId: 1, size: 'M', qty: 'not-a-number' }],
      }),
    });
    assert.equal(nanQtyRes.status, 400);

    const noSqlFilterRes = await fetch(`${baseUrl}/api/orders?status[$ne]=cancelled`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(noSqlFilterRes.status, 400);

    const nonStringOtpRes = await fetch(`${baseUrl}/api/auth/customer/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: { $ne: '' }, mode: 'login' }),
    });
    assert.equal(nonStringOtpRes.status, 400);

    const pagedOrdersRes = await fetch(`${baseUrl}/api/orders?page=1&limit=2`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(pagedOrdersRes.status, 200);
    const pagedOrders = await pagedOrdersRes.json();
    assert.equal(pagedOrders.page, 1);
    assert.equal(pagedOrders.limit, 2);
    assert.equal(pagedOrders.total, 3);
    assert.equal(pagedOrders.totalPages, 2);
    assert.equal(pagedOrders.items.length, 2);
  });
});
