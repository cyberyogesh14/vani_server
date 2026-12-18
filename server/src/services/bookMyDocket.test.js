import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { createApp } from '../index.js';
import Order from '../models/Order.js';
import AdminSecurity from '../models/AdminSecurity.js';
import RateLimitBucket from '../models/RateLimitBucket.js';
import {
  clearBookMyDocketTokenCache,
  createBookMyDocketShipment,
  normalizeParcelDimensions,
} from './bookMyDocket.js';

function withBmdEnv(fn) {
  const prev = {
    email: process.env.BOOKMYDOCKET_EMAIL,
    password: process.env.BOOKMYDOCKET_PASSWORD,
    webhookSecret: process.env.BOOKMYDOCKET_WEBHOOK_SECRET,
  };
  process.env.BOOKMYDOCKET_EMAIL = 'merchant@vanigarments.in';
  process.env.BOOKMYDOCKET_PASSWORD = 'test-password';
  process.env.BOOKMYDOCKET_WEBHOOK_SECRET = 'test-bmd-webhook-secret';
  clearBookMyDocketTokenCache();
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      clearBookMyDocketTokenCache();
      if (prev.email === undefined) delete process.env.BOOKMYDOCKET_EMAIL;
      else process.env.BOOKMYDOCKET_EMAIL = prev.email;
      if (prev.password === undefined) delete process.env.BOOKMYDOCKET_PASSWORD;
      else process.env.BOOKMYDOCKET_PASSWORD = prev.password;
      if (prev.webhookSecret === undefined) delete process.env.BOOKMYDOCKET_WEBHOOK_SECRET;
      else process.env.BOOKMYDOCKET_WEBHOOK_SECRET = prev.webhookSecret;
    });
}

test('BookMyDocket rejects Kaithal 136027 self-pickup orders', async () => {
  await withBmdEnv(async () => {
    await assert.rejects(
      () =>
        createBookMyDocketShipment({
          orderNumber: 'BB-100',
          pinCode: '136027',
          fulfilmentMethod: 'SELF_PICKUP',
          items: [{ productId: 1, name: 'Dress', qty: 1, price: 2499 }],
        }),
      /136027/
    );
  });
});

test('BookMyDocket caches token, retries once on 401, and sends weight in grams & dimensions in cm', async () => {
  await withBmdEnv(async () => {
    let authCalls = 0;
    let shipmentCalls = 0;
    let lastPayload = null;

    const fakeFetch = async (url, init) => {
      if (url.includes('/auth/login')) {
        authCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-request-id': `auth-req-${authCalls}` }),
          json: async () => ({ token: `tok-${authCalls}`, expires_in: 86400 }),
        };
      }
      if (url.includes('/shipments')) {
        shipmentCalls += 1;
        lastPayload = JSON.parse(init.body);
        if (shipmentCalls === 1) {
          return {
            ok: false,
            status: 401,
            headers: new Headers({ 'x-request-id': 'ship-req-401' }),
            json: async () => ({ message: 'Token expired' }),
          };
        }
        return {
          ok: true,
          status: 201,
          headers: new Headers({ 'x-request-id': 'ship-req-ok' }),
          json: async () => ({
            request_id: 'ship-req-ok',
            awb_number: 'AWB998877',
            courier_name: 'Delhivery',
            label_url: 'https://bookmydocket.com/label/AWB998877',
            tracking_url: 'https://bookmydocket.com/track/AWB998877',
            status: 'booked',
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const parcel = normalizeParcelDimensions([
      { productId: 1, qty: 2, weightGrams: 450 },
    ]);
    assert.deepEqual(parcel, {
      weightGrams: 900,
      dimensionsCm: { length: 30, width: 25, height: 5 },
    });

    const res = await createBookMyDocketShipment(
      {
        orderNumber: 'BB-200',
        pinCode: '136026',
        fulfilmentMethod: 'HOME_DELIVERY',
        paymentMethod: 'COD',
        total: 2499,
        customerName: 'Meera',
        phone: '9876543210',
        email: 'meera@example.com',
        address: '45 Model Town',
        city: 'Pehowa',
        items: [{ productId: 1, name: 'Dress', qty: 2, price: 1249.5, weightGrams: 450 }],
      },
      {},
      { fetchImpl: fakeFetch }
    );

    assert.equal(authCalls, 2);
    assert.equal(shipmentCalls, 2);
    assert.equal(lastPayload.weight_grams, 900);
    assert.equal(lastPayload.length_cm, 30);
    assert.equal(lastPayload.width_cm, 25);
    assert.equal(lastPayload.height_cm, 5);
    assert.equal(res.awbNumber, 'AWB998877');
    assert.equal(res.courierName, 'Delhivery');
    assert.equal(res.requestId, 'ship-req-ok');
  });
});

test('BookMyDocket handles 402 wallet, 403 KYC, and 422 validation errors with requestId', async () => {
  await withBmdEnv(async () => {
    for (const [status, pattern] of [
      [402, /₹200 minimum/],
      [403, /KYC/],
      [422, /validation failed/],
    ]) {
      clearBookMyDocketTokenCache();
      const fakeFetch = async (url) => {
        if (url.includes('/auth/login')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ token: 'tok-1' }),
          };
        }
        return {
          ok: false,
          status,
          headers: new Headers({ 'x-request-id': `err-${status}` }),
          json: async () => ({ message: 'Invalid pincode or account' }),
        };
      };

      await assert.rejects(
        () =>
          createBookMyDocketShipment(
            {
              orderNumber: 'BB-300',
              pinCode: '136026',
              fulfilmentMethod: 'HOME_DELIVERY',
              items: [{ productId: 1, name: 'Dress', qty: 1, price: 1000 }],
            },
            {},
            { fetchImpl: fakeFetch }
          ),
        (err) => {
          assert.equal(err.status, status);
          assert.equal(err.requestId, `err-${status}`);
          assert.match(err.message, pattern);
          return true;
        }
      );
    }
  });
});

test('Shipping routes block Kaithal 136027 booking and accept webhook updates for home delivery', async () => {
  await withBmdEnv(async () => {
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef';

    const origOrderFindById = Order.findById;
    const origOrderFindOne = Order.findOne;
    const origAdminSecFindOne = AdminSecurity.findOne;
    const origRateFindOneAndUpdate = RateLimitBucket.findOneAndUpdate;

    const pickupOrder = {
      _id: 'ord_pickup',
      orderNumber: 'BB-P1',
      pinCode: '136027',
      fulfilmentMethod: 'SELF_PICKUP',
      status: 'confirmed',
    };
    const deliveryOrder = {
      _id: 'ord_deliv',
      orderNumber: 'BB-D1',
      pinCode: '136026',
      fulfilmentMethod: 'HOME_DELIVERY',
      status: 'shipped',
      awbNumber: 'AWB112233',
      trackingStatus: 'booked',
      async save() {
        return this;
      },
    };

    Order.findById = async (id) =>
      id === 'ord_pickup' ? pickupOrder : id === 'ord_deliv' ? deliveryOrder : null;
    Order.findOne = async (filter) =>
      filter?.awbNumber === 'AWB112233' ? deliveryOrder : null;
    AdminSecurity.findOne = () => ({
      select() {
        return this;
      },
      lean: async () => ({ tokenVersion: 0 }),
    });
    RateLimitBucket.findOneAndUpdate = async () => ({
      count: 1,
      resetAt: new Date(Date.now() + 60000),
    });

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

    try {
      const blockRes = await fetch(`${baseUrl}/api/shipping/bookmydocket/book/ord_pickup`, {
        method: 'POST',
        headers: { Cookie: `bloom_admin_token=${adminToken}` },
      });
      assert.equal(blockRes.status, 400);

      const badWebhook = await fetch(`${baseUrl}/api/shipping/bookmydocket/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'wrong' },
        body: JSON.stringify({ awb_number: 'AWB112233', status: 'delivered' }),
      });
      assert.equal(badWebhook.status, 401);

      const okWebhook = await fetch(`${baseUrl}/api/shipping/bookmydocket/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-secret': 'test-bmd-webhook-secret',
        },
        body: JSON.stringify({ awb_number: 'AWB112233', status: 'delivered' }),
      });
      assert.equal(okWebhook.status, 200);
      assert.equal(deliveryOrder.status, 'delivered');
      assert.equal(deliveryOrder.trackingStatus, 'delivered');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      Order.findById = origOrderFindById;
      Order.findOne = origOrderFindOne;
      AdminSecurity.findOne = origAdminSecFindOne;
      RateLimitBucket.findOneAndUpdate = origRateFindOneAndUpdate;
    }
  });
});
