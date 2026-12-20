import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { createApp } from '../index.js';
import Order from '../models/Order.js';
import AdminSecurity from '../models/AdminSecurity.js';
import RateLimitBucket from '../models/RateLimitBucket.js';
import {
  cancelBookMyDocketShipment,
  checkBookMyDocketServiceability,
  clearBookMyDocketPickupCache,
  clearBookMyDocketTokenCache,
  createBookMyDocketShipment,
  getBookMyDocketConfig,
  getBookMyDocketWalletBalance,
  normalizeParcelDimensions,
  trackBookMyDocketShipment,
} from './bookMyDocket.js';

function withBmdEnv(fn) {
  const keys = [
    'BMD_BASE_URL',
    'BMD_EMAIL',
    'BMD_PASSWORD',
    'BMD_PICKUP_PINCODE',
    'BMD_PICKUP_ADDRESS_ID',
    'BMD_WEBHOOK_SECRET',
    'BOOKMYDOCKET_EMAIL',
    'BOOKMYDOCKET_PASSWORD',
    'BOOKMYDOCKET_WEBHOOK_SECRET',
  ];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

  process.env.BMD_BASE_URL = 'https://bookmydocket.com/';
  process.env.BMD_EMAIL = 'merchant@vanigarments.in';
  process.env.BMD_PASSWORD = 'test-password';
  process.env.BMD_PICKUP_PINCODE = '136027';
  delete process.env.BMD_PICKUP_ADDRESS_ID;
  process.env.BMD_WEBHOOK_SECRET = 'test-bmd-webhook-secret';
  clearBookMyDocketTokenCache();
  clearBookMyDocketPickupCache();

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      clearBookMyDocketTokenCache();
      clearBookMyDocketPickupCache();
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    });
}

test('BookMyDocket config reads BMD_* env vars and normalizes bare domain to www', async () => {
  await withBmdEnv(async () => {
    const cfg = getBookMyDocketConfig();
    assert.equal(cfg.baseUrl, 'https://www.bookmydocket.com');
    assert.equal(cfg.email, 'merchant@vanigarments.in');
    assert.equal(cfg.password, 'test-password');
    assert.equal(cfg.pickupPincode, '136027');
    assert.equal(cfg.bookPath, '/api/v1/shipments/book');
    assert.equal(cfg.trackPath, '/api/v1/shipments/track');
    assert.equal(cfg.cancelPath, '/api/v1/shipments/cancel');
  });
});

test('BookMyDocket rejects Kaithal 136027 self-pickup orders and serviceability checks', async () => {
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

    await assert.rejects(
      () => checkBookMyDocketServiceability({ deliveryPincode: '136027' }),
      /136027/
    );
  });
});

test('BookMyDocket caches data.token, fetches pickup_address_id, retries on 401, and sends exact v1 booking payload', async () => {
  await withBmdEnv(async () => {
    let authCalls = 0;
    let pickupCalls = 0;
    let bookCalls = 0;
    let lastBookUrl = '';
    let lastBookPayload = null;

    const fakeFetch = async (url, init) => {
      if (url.endsWith('/api/v1/auth/login')) {
        authCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-request-id': `auth-req-${authCalls}` }),
          json: async () => ({
            success: true,
            status_code: 200,
            data: { token: `tok-${authCalls}`, expires_in: 86400 },
            request_id: `auth-req-${authCalls}`,
          }),
        };
      }
      if (url.endsWith('/api/v1/pickup-addresses/list')) {
        pickupCalls += 1;
        assert.equal(init.headers.Authorization, 'Bearer tok-1');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-request-id': 'pickup-req-1' }),
          json: async () => ({
            success: true,
            status_code: 200,
            data: {
              total: 1,
              pickup_addresses: [{ id: 'pickup_abc', pincode: '136027', is_default: true }],
            },
            request_id: 'pickup-req-1',
          }),
        };
      }
      if (url.endsWith('/api/v1/shipments/book')) {
        bookCalls += 1;
        lastBookUrl = url;
        lastBookPayload = JSON.parse(init.body);
        if (bookCalls === 1) {
          return {
            ok: false,
            status: 401,
            headers: new Headers({ 'x-request-id': 'book-req-401' }),
            json: async () => ({ success: false, status_code: 401, message: 'Token expired' }),
          };
        }
        assert.equal(init.headers.Authorization, 'Bearer tok-2');
        return {
          ok: true,
          status: 201,
          headers: new Headers({ 'x-request-id': 'book-req-ok' }),
          json: async () => ({
            success: true,
            status_code: 201,
            request_id: 'book-req-ok',
            data: {
              awb_number: 'AWB998877',
              courier_name: 'DELHIVERY',
              label_url: 'https://www.bookmydocket.com/label/AWB998877',
              tracking_url: 'https://www.bookmydocket.com/track/AWB998877',
              charges: 44.84,
              status: 'booked',
            },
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
      dimensionsCm: { length: 10, breadth: 10, height: 5 },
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
    assert.equal(pickupCalls, 1);
    assert.equal(bookCalls, 2);
    assert.equal(lastBookUrl, 'https://www.bookmydocket.com/api/v1/shipments/book');
    assert.equal(lastBookPayload.order_value, 2499);
    assert.equal(lastBookPayload.payment_mode, 'cod');
    assert.equal(lastBookPayload.weight, 900);
    assert.deepEqual(lastBookPayload.package, { weight: 900, length: 10, breadth: 10, height: 5 });
    assert.equal(lastBookPayload.pickup_address_id, 'pickup_abc');
    assert.equal(lastBookPayload.delivery_address.state, 'Haryana');
    assert.equal(lastBookPayload.delivery_address.pincode, '136026');
    assert.deepEqual(lastBookPayload.products, [
      { name: 'Dress', quantity: 2, price: 1249.5, sku: '1' },
    ]);
    assert.equal(res.awbNumber, 'AWB998877');
    assert.equal(res.courierName, 'DELHIVERY');
    assert.equal(res.charges, 44.84);
    assert.equal(res.requestId, 'book-req-ok');
  });
});

test('BookMyDocket wallet, serviceability, track, and cancel use exact v1 endpoints and envelopes', async () => {
  await withBmdEnv(async () => {
    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/api/v1/auth/login')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ success: true, data: { token: 'tok-1', expires_in: 86400 } }),
        };
      }
      if (url.endsWith('/api/v1/wallet/balance')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            success: true,
            data: { balance: 500, currency: 'INR', minimum_balance_required: 200, is_booking_allowed: true },
          }),
        };
      }
      if (url.endsWith('/api/v1/shipments/check-serviceability')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            success: true,
            data: {
              pickup_pincode: '136027',
              delivery_pincode: '136026',
              applicable_weight_kg: 0.5,
              total_services: 1,
              available_services: [
                {
                  courier_service_id: 'svc_1',
                  courier_name: 'DELHIVERY',
                  rate: 38,
                  cod_charges: 0,
                  gst: 6.84,
                  total: 44.84,
                  estimated_delivery_days: '3-5 Days',
                },
              ],
            },
          }),
        };
      }
      if (url.endsWith('/api/v1/shipments/track')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            success: true,
            data: { awb_number: 'AWB1', courier_name: 'DELHIVERY', status: 'in_transit', scans: [] },
          }),
        };
      }
      if (url.endsWith('/api/v1/shipments/cancel')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            success: true,
            message: 'Cancelled',
            data: { awb_number: 'AWB1', order_id: 'BB-1', status: 'cancelled' },
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const wallet = await getBookMyDocketWalletBalance({ fetchImpl: fakeFetch });
    assert.equal(wallet.balance, 500);
    assert.equal(wallet.isBookingAllowed, true);

    const svc = await checkBookMyDocketServiceability(
      { deliveryPincode: '136026', weightGrams: 500, paymentMode: 'prepaid', shipmentValue: 1000 },
      { fetchImpl: fakeFetch }
    );
    assert.equal(svc.availableServices.length, 1);
    assert.equal(svc.availableServices[0].courierServiceId, 'svc_1');

    const trk = await trackBookMyDocketShipment({ awbNumber: 'AWB1' }, { fetchImpl: fakeFetch });
    assert.equal(trk.trackingStatus, 'in_transit');

    const can = await cancelBookMyDocketShipment(
      { awbNumber: 'AWB1', orderId: 'BB-1', reason: 'Customer cancelled' },
      { fetchImpl: fakeFetch }
    );
    assert.equal(can.status, 'cancelled');

    const trackCall = calls.find((c) => c.url.endsWith('/api/v1/shipments/track'));
    assert.equal(trackCall.method, 'POST');
    assert.deepEqual(trackCall.body, { awb_number: 'AWB1' });

    const cancelCall = calls.find((c) => c.url.endsWith('/api/v1/shipments/cancel'));
    assert.equal(cancelCall.method, 'POST');
    assert.deepEqual(cancelCall.body, {
      awb_number: 'AWB1',
      order_id: 'BB-1',
      reason: 'Customer cancelled',
    });
  });
});

test('BookMyDocket handles 402, 403, 409, 422, and 429 errors with requestId', async () => {
  await withBmdEnv(async () => {
    process.env.BMD_PICKUP_ADDRESS_ID = 'pickup_preset';
    for (const [status, pattern] of [
      [402, /bookmydocket\.com\/seller\/wallet/],
      [403, /KYC/],
      [409, /already exists/],
      [422, /validation failed/],
      [429, /rate limit/],
    ]) {
      clearBookMyDocketTokenCache();
      const fakeFetch = async (url) => {
        if (url.endsWith('/api/v1/pickup-addresses/list')) {
          throw new Error('Should skip pickup list lookup when BMD_PICKUP_ADDRESS_ID is set');
        }
        if (url.endsWith('/api/v1/auth/login')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ success: true, data: { token: 'tok-1' } }),
          };
        }
        return {
          ok: false,
          status,
          headers: new Headers({ 'x-request-id': `err-${status}` }),
          json: async () => ({ success: false, status_code: status, message: 'API rejection' }),
        };
      };

      await assert.rejects(
        () =>
          createBookMyDocketShipment(
            {
              orderNumber: 'BB-300',
              pinCode: '136026',
              fulfilmentMethod: 'HOME_DELIVERY',
              customerName: 'Meera',
              phone: '9876543210',
              address: '45 Model Town',
              city: 'Pehowa',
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
