import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import {
  buildOrderTemplateComponents,
  formatOrderNotificationMessage,
  getWhatsAppConfig,
  isOrderEligibleForWhatsAppNotification,
  notifyAdminOfNewOrder,
  sanitizeTemplateParam,
} from './whatsappService.js';
import { sanitizeOrderForCustomer } from '../models/Order.js';
import ordersRouter from '../routes/orders.js';

function withWhatsAppEnv(overrides, fn) {
  const keys = [
    'WHATSAPP_ACCESS_TOKEN',
    'WHATSAPP_PHONE_NUMBER_ID',
    'WHATSAPP_ADMIN_NUMBER',
    'WHATSAPP_API_VERSION',
    'WHATSAPP_TEMPLATE_NAME',
    'WHATSAPP_TEMPLATE_LANGUAGE',
    'WHATSAPP_TIMEOUT_MS',
    'JWT_SECRET',
  ];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

  const defaults = {
    WHATSAPP_ACCESS_TOKEN: 'EAAG_test_secret_token_do_not_leak',
    WHATSAPP_PHONE_NUMBER_ID: '123456789012345',
    WHATSAPP_ADMIN_NUMBER: '+91 9254112289',
    WHATSAPP_API_VERSION: 'v22.0',
    WHATSAPP_TEMPLATE_NAME: 'new_order_admin_alert',
    WHATSAPP_TEMPLATE_LANGUAGE: 'en',
    WHATSAPP_TIMEOUT_MS: '8000',
    JWT_SECRET: 'test-jwt-secret-at-least-32-characters-long',
  };

  Object.assign(process.env, defaults, overrides);

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of keys) {
        if (prev[key] === undefined) delete process.env[key];
        else process.env[key] = prev[key];
      }
    });
}

function makeOrderDoc(overrides = {}) {
  return {
    _id: overrides._id || '675f1a2b3c4d5e6f7a8b9c01',
    orderNumber: overrides.orderNumber || 'BB-ABC12-9F01',
    customerName: 'Ananya Sharma',
    email: 'ananya@example.com',
    phone: '+91 9254112289',
    address: '42 Rose Lane, Bandra West',
    city: 'Mumbai',
    paymentMethod: 'COD',
    paymentStatus: 'pending',
    razorpayPaymentId: '',
    promoCode: '',
    subtotal: 4998,
    discountAmount: 0,
    shippingAmount: 0,
    total: 4998,
    items: [
      { productId: 1, name: 'Blush Linen Midi', size: 'M', price: 2499, qty: 2 },
    ],
    status: 'pending',
    createdAt: new Date('2026-12-14T12:00:00.000Z'),
    whatsappNotification: {
      status: 'pending',
      messageId: '',
      attempts: 0,
      lastAttemptAt: null,
      sentAt: null,
      errorCode: '',
      errorMessage: '',
      lockExpiresAt: null,
    },
    ...overrides,
  };
}

/**
 * Minimal in-memory OrderModel supporting atomic findOneAndUpdate lock semantics.
 */
function createInMemoryOrderModel(initialOrders = []) {
  const store = new Map(initialOrders.map((o) => [String(o._id), structuredClone(o)]));

  function matchesLock(wa, now) {
    return !wa.lockExpiresAt || new Date(wa.lockExpiresAt).getTime() <= now.getTime();
  }

  return {
    store,
    async findOneAndUpdate(query, update) {
      const doc = store.get(String(query._id));
      if (!doc) return null;

      const allowed = query['whatsappNotification.status']?.$in || [];
      if (!allowed.includes(doc.whatsappNotification.status)) return null;

      const now = new Date();
      if (!matchesLock(doc.whatsappNotification, now)) return null;

      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('whatsappNotification.')) {
            doc.whatsappNotification[k.slice('whatsappNotification.'.length)] = v;
          }
        }
      }
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          if (k.startsWith('whatsappNotification.')) {
            const field = k.slice('whatsappNotification.'.length);
            doc.whatsappNotification[field] = (doc.whatsappNotification[field] || 0) + v;
          }
        }
      }
      return structuredClone(doc);
    },
    async findByIdAndUpdate(id, update) {
      const doc = store.get(String(id));
      if (!doc) return null;
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('whatsappNotification.')) {
            doc.whatsappNotification[k.slice('whatsappNotification.'.length)] = v;
          }
        }
      }
      return structuredClone(doc);
    },
    findById(id) {
      const doc = store.get(String(id));
      const chain = {
        select() {
          return chain;
        },
        lean() {
          return Promise.resolve(doc ? structuredClone(doc) : null);
        },
        then(resolve, reject) {
          return Promise.resolve(doc ? structuredClone(doc) : null).then(resolve, reject);
        },
      };
      return chain;
    },
  };
}

test('Scenario 1: Successful COD order sends Meta Cloud API template and records messageId', async () => {
  await withWhatsAppEnv({}, async () => {
    const order = makeOrderDoc({ paymentMethod: 'COD', paymentStatus: 'pending' });
    const OrderModel = createInMemoryOrderModel([order]);
    const calls = [];

    const httpClient = {
      async post(url, payload, config) {
        calls.push({ url, payload, config });
        return { data: { messages: [{ id: 'wamid.HBgMOTE5ODc2NTQzMjEwVAg=' }] } };
      },
    };

    const result = await notifyAdminOfNewOrder(order, { OrderModel, httpClient });
    assert.equal(result.sent, true);
    assert.equal(result.status, 'sent');
    assert.equal(result.messageId, 'wamid.HBgMOTE5ODc2NTQzMjEwVAg=');
    assert.equal(calls.length, 1);

    const call = calls[0];
    assert.equal(call.url, 'https://graph.facebook.com/v22.0/123456789012345/messages');
    assert.equal(call.config.headers.Authorization, 'Bearer EAAG_test_secret_token_do_not_leak');
    assert.equal(call.config.timeout, 8000);
    assert.equal(call.payload.to, '919876543210');
    assert.equal(call.payload.type, 'template');
    assert.equal(call.payload.template.name, 'new_order_admin_alert');
    assert.equal(call.payload.template.language.code, 'en');
    assert.equal(call.payload.template.components[0].parameters.length, 13);

    const saved = OrderModel.store.get(order._id);
    assert.equal(saved.whatsappNotification.status, 'sent');
    assert.equal(saved.whatsappNotification.messageId, 'wamid.HBgMOTE5ODc2NTQzMjEwVAg=');
    assert.equal(saved.whatsappNotification.attempts, 1);
    assert.ok(saved.whatsappNotification.sentAt instanceof Date);
    assert.equal(saved.whatsappNotification.lockExpiresAt, null);
  });
});

test('Scenario 2: Successful online Razorpay order sends paid notification with Razorpay payment ID', async () => {
  await withWhatsAppEnv({}, async () => {
    const order = makeOrderDoc({
      paymentMethod: 'Razorpay',
      paymentStatus: 'paid',
      razorpayPaymentId: 'pay_Q123456789',
      status: 'confirmed',
    });
    const OrderModel = createInMemoryOrderModel([order]);
    let capturedPayload = null;

    const httpClient = {
      async post(_url, payload) {
        capturedPayload = payload;
        return { data: { messages: [{ id: 'wamid.RAZORPAY_OK' }] } };
      },
    };

    const result = await notifyAdminOfNewOrder(order, { OrderModel, httpClient });
    assert.equal(result.sent, true);
    const params = capturedPayload.template.components[0].parameters.map((p) => p.text);
    assert.equal(params[10], 'Razorpay');
    assert.equal(params[11], 'paid (pay_Q123456789)');
  });
});

test('Scenario 3: Failed or unpaid online payment does not send WhatsApp notification', async () => {
  await withWhatsAppEnv({}, async () => {
    let callCount = 0;
    const httpClient = {
      async post() {
        callCount += 1;
        return { data: { messages: [{ id: 'wamid.SHOULD_NOT_SEND' }] } };
      },
    };

    const failedOrder = makeOrderDoc({ paymentMethod: 'Razorpay', paymentStatus: 'failed' });
    const unpaidRazorpay = makeOrderDoc({ paymentMethod: 'Razorpay', paymentStatus: 'pending' });
    const cancelledOrder = makeOrderDoc({ paymentMethod: 'COD', status: 'cancelled' });

    for (const candidate of [failedOrder, unpaidRazorpay, cancelledOrder]) {
      const OrderModel = createInMemoryOrderModel([candidate]);
      const res = await notifyAdminOfNewOrder(candidate, { OrderModel, httpClient });
      assert.equal(res.sent, false);
      assert.equal(res.skipped, true);
      assert.equal(isOrderEligibleForWhatsAppNotification(candidate).eligible, false);
    }

    assert.equal(callCount, 0);
  });
});

test('Scenario 4: WhatsApp API unavailable marks failed safely without throwing', async () => {
  await withWhatsAppEnv({}, async () => {
    const order = makeOrderDoc();
    const OrderModel = createInMemoryOrderModel([order]);

    const httpClient = {
      async post() {
        const err = new Error('timeout of 8000ms exceeded');
        err.code = 'ECONNABORTED';
        throw err;
      },
    };

    const res = await notifyAdminOfNewOrder(order, { OrderModel, httpClient });
    assert.equal(res.sent, false);
    assert.equal(res.status, 'failed');
    assert.equal(res.errorCode, 'WHATSAPP_TIMEOUT');

    const saved = OrderModel.store.get(order._id);
    assert.equal(saved.whatsappNotification.status, 'failed');
    assert.equal(saved.whatsappNotification.errorCode, 'WHATSAPP_TIMEOUT');
    assert.equal(saved.whatsappNotification.lockExpiresAt, null);
  });
});

test('Scenario 5: Invalid WhatsApp access token handles 401/190 without exposing secret token', async () => {
  await withWhatsAppEnv({ WHATSAPP_ACCESS_TOKEN: 'EAAG_TOP_SECRET_999' }, async () => {
    const order = makeOrderDoc();
    const OrderModel = createInMemoryOrderModel([order]);

    const httpClient = {
      async post() {
        const err = new Error('Request failed with status code 401 for Bearer EAAG_TOP_SECRET_999');
        err.response = {
          status: 401,
          data: {
            error: {
              message: 'Error validating access token: Session has expired (EAAG_TOP_SECRET_999)',
              type: 'OAuthException',
              code: 190,
            },
          },
        };
        throw err;
      },
    };

    const res = await notifyAdminOfNewOrder(order, { OrderModel, httpClient });
    assert.equal(res.sent, false);
    assert.equal(res.errorCode, 'INVALID_ACCESS_TOKEN');
    assert.equal(res.errorMessage.includes('EAAG_TOP_SECRET_999'), false);
    assert.equal(res.errorMessage.includes('[REDACTED]'), true);
  });
});

test('Scenario 6: Invalid recipient number is rejected cleanly locally and from Meta API', async () => {
  await withWhatsAppEnv({ WHATSAPP_ADMIN_NUMBER: '12345' }, async () => {
    assert.equal(getWhatsAppConfig().configured, false);
    const order = makeOrderDoc();
    const OrderModel = createInMemoryOrderModel([order]);
    let called = false;
    const httpClient = {
      async post() {
        called = true;
        return {};
      },
    };

    const res = await notifyAdminOfNewOrder(order, { OrderModel, httpClient });
    assert.equal(called, false);
    assert.equal(res.sent, false);
    assert.equal(res.errorCode, 'INVALID_RECIPIENT_NUMBER');
  });

  await withWhatsAppEnv({}, async () => {
    const order = makeOrderDoc();
    const OrderModel = createInMemoryOrderModel([order]);
    const httpClient = {
      async post() {
        const err = new Error('Bad recipient');
        err.response = {
          status: 400,
          data: { error: { code: 131030, message: 'Recipient phone number not in allowed list' } },
        };
        throw err;
      },
    };
    const res = await notifyAdminOfNewOrder(order, { OrderModel, httpClient });
    assert.equal(res.errorCode, 'INVALID_RECIPIENT_NUMBER');
  });
});

test('Template rejection and parameter sanitization follow Meta rules', () => {
  const sanitized = sanitizeTemplateParam('Line 1\nLine 2\t\tCol     End', 100);
  assert.equal(sanitized, 'Line 1 Line 2 Col End');

  const order = makeOrderDoc({
    address: 'Line 1\nApartment 4B\tTower 2',
    promoCode: 'BLOOM10',
    discountAmount: 500,
    shippingAmount: 100,
    total: 4598,
  });
  const components = buildOrderTemplateComponents(order);
  for (const param of components[0].parameters) {
    assert.ok(param.text.length > 0);
    assert.equal(/[\r\n\t]/.test(param.text), false);
    assert.equal(/ {5,}/.test(param.text), false);
  }

  const preview = formatOrderNotificationMessage(order);
  assert.ok(preview.includes('🛍️ NEW ORDER RECEIVED!'));
  assert.ok(preview.includes('Discount: ₹500 (BLOOM10)'));
  assert.ok(preview.includes('Shipping Charges: ₹100'));
});

test('Scenario 7: Duplicate notification prevention blocks concurrent & repeat sends', async () => {
  await withWhatsAppEnv({}, async () => {
    const order = makeOrderDoc();
    const OrderModel = createInMemoryOrderModel([order]);
    let httpCalls = 0;

    const httpClient = {
      async post() {
        httpCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { data: { messages: [{ id: `wamid.ONCE_${httpCalls}` }] } };
      },
    };

    const [first, second, third] = await Promise.all([
      notifyAdminOfNewOrder(order, { OrderModel, httpClient }),
      notifyAdminOfNewOrder(order, { OrderModel, httpClient }),
      notifyAdminOfNewOrder(order, { OrderModel, httpClient }),
    ]);

    assert.equal(httpCalls, 1);
    const sentCount = [first, second, third].filter((r) => r.sent).length;
    assert.equal(sentCount, 1);

    const retryAfterSent = await notifyAdminOfNewOrder(order, {
      OrderModel,
      httpClient,
      isRetry: true,
    });
    assert.equal(retryAfterSent.sent, false);
    assert.equal(retryAfterSent.alreadySent, true);
    assert.equal(httpCalls, 1);
  });
});

test('Scenario 8: Admin manually retries a failed notification successfully', async () => {
  await withWhatsAppEnv({}, async () => {
    const order = makeOrderDoc();
    const OrderModel = createInMemoryOrderModel([order]);
    let attempt = 0;

    const httpClient = {
      async post() {
        attempt += 1;
        if (attempt === 1) {
          const err = new Error('Meta template error');
          err.response = {
            status: 400,
            data: { error: { code: 132001, message: 'Template name does not exist in the translation' } },
          };
          throw err;
        }
        return { data: { messages: [{ id: 'wamid.RETRY_SUCCESS_2' }] } };
      },
    };

    const first = await notifyAdminOfNewOrder(order, { OrderModel, httpClient });
    assert.equal(first.sent, false);
    assert.equal(first.errorCode, 'TEMPLATE_REJECTED');

    const retry = await notifyAdminOfNewOrder(order, { OrderModel, httpClient, isRetry: true });
    assert.equal(retry.sent, true);
    assert.equal(retry.messageId, 'wamid.RETRY_SUCCESS_2');

    const saved = OrderModel.store.get(order._id);
    assert.equal(saved.whatsappNotification.status, 'sent');
    assert.equal(saved.whatsappNotification.attempts, 2);
    assert.equal(saved.whatsappNotification.errorCode, '');
    assert.equal(saved.whatsappNotification.errorMessage, '');
  });
});

test('Scenario 9: Multiple orders placed simultaneously each send their own notification', async () => {
  await withWhatsAppEnv({}, async () => {
    const orders = Array.from({ length: 5 }, (_, i) =>
      makeOrderDoc({
        _id: `675f1a2b3c4d5e6f7a8b9c1${i}`,
        orderNumber: `BB-MULTI-000${i}`,
      })
    );
    const OrderModel = createInMemoryOrderModel(orders);
    let seq = 0;

    const httpClient = {
      async post(_url, payload) {
        seq += 1;
        const orderNum = payload.template.components[0].parameters[0].text;
        return { data: { messages: [{ id: `wamid.${orderNum}` }] } };
      },
    };

    const results = await Promise.all(
      orders.map((ord) => notifyAdminOfNewOrder(ord, { OrderModel, httpClient }))
    );

    assert.equal(seq, 5);
    assert.equal(results.every((r) => r.sent), true);
    for (const ord of orders) {
      assert.equal(
        OrderModel.store.get(ord._id).whatsappNotification.messageId,
        `wamid.${ord.orderNumber}`
      );
    }
  });
});

test('Customer order sanitization strips whatsappNotification and retry endpoint enforces admin auth', async () => {
  const order = makeOrderDoc({
    whatsappNotification: {
      status: 'failed',
      errorCode: 'INVALID_ACCESS_TOKEN',
      errorMessage: 'internal detail',
    },
  });
  const customerOrder = sanitizeOrderForCustomer(order);
  assert.equal('whatsappNotification' in customerOrder, false);

  await withWhatsAppEnv({}, async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/orders', ordersRouter);

    const server = app.listen(0);
    try {
      const { port } = server.address();
      const unauthRes = await fetch(`http://127.0.0.1:${port}/api/orders/675f1a2b3c4d5e6f7a8b9c01/whatsapp-retry`, {
        method: 'POST',
      });
      assert.equal(unauthRes.status, 401);

      const customerJwt = jwt.sign(
        { sub: 'cust1', role: 'customer', tv: 0 },
        process.env.JWT_SECRET,
        { expiresIn: '1h' }
      );
      const nonAdminRes = await fetch(`http://127.0.0.1:${port}/api/orders/675f1a2b3c4d5e6f7a8b9c01/whatsapp-retry`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${customerJwt}` },
      });
      assert.equal(nonAdminRes.status, 403);
    } finally {
      server.close();
    }
  });
});
