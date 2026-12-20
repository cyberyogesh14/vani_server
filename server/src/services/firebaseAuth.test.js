import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../index.js';
import Customer from '../models/Customer.js';
import Order from '../models/Order.js';
import VerifiedFirebaseToken from '../models/VerifiedFirebaseToken.js';
import RateLimitBucket from '../models/RateLimitBucket.js';
import { normalizeIndianMobile, toE164IndianMobile, isValidIndianMobile } from '../utils/phone.js';
import { setFirebaseTokenVerifierForTests, verifyFirebaseIdToken } from './firebaseAdmin.js';
import { verifyPassword } from '../utils/password.js';
import { verifyCheckoutVerificationToken } from '../utils/firebaseCheckoutToken.js';

function createQueryChain(result) {
  const chain = {
    select() {
      return chain;
    },
    sort() {
      return chain;
    },
    limit() {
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

test('phone normalization and E.164 formatting', () => {
  assert.equal(normalizeIndianMobile('+91 98765-43210'), '9876543210');
  assert.equal(normalizeIndianMobile('09876543210'), '9876543210');
  assert.equal(toE164IndianMobile('9876543210'), '+919876543210');
  assert.equal(isValidIndianMobile('9876543210'), true);
  assert.equal(isValidIndianMobile('1234567890'), false);
  assert.throws(() => normalizeIndianMobile('5123456789'), /starting with 6–9/);
  assert.throws(() => normalizeIndianMobile('98765'), /valid 10-digit/);
});

test('verifyFirebaseIdToken validates phone_number, provider, freshness, and errors', async () => {
  const nowSec = Math.floor(Date.now() / 1000);

  // Valid Firebase phone token
  const ok = await verifyFirebaseIdToken('a'.repeat(40), {
    verifier: async () => ({
      uid: 'uid_abc123',
      phone_number: '+919876543210',
      auth_time: nowSec - 10,
      exp: nowSec + 3600,
      firebase: { sign_in_provider: 'phone' },
    }),
  });
  assert.equal(ok.uid, 'uid_abc123');
  assert.equal(ok.phone, '9876543210');
  assert.equal(ok.e164Phone, '+919876543210');

  // Missing phone_number rejected
  await assert.rejects(
    () =>
      verifyFirebaseIdToken('b'.repeat(40), {
        verifier: async () => ({
          uid: 'uid_no_phone',
          auth_time: nowSec,
          firebase: { sign_in_provider: 'password' },
        }),
      }),
    (err) => err.status === 403 && err.code === 'firebase_phone_missing'
  );

  // Stale auth_time rejected
  await assert.rejects(
    () =>
      verifyFirebaseIdToken('c'.repeat(40), {
        maxAgeSeconds: 300,
        verifier: async () => ({
          uid: 'uid_stale',
          phone_number: '+919876543210',
          auth_time: nowSec - 900,
          firebase: { sign_in_provider: 'phone' },
        }),
      }),
    (err) => err.status === 401 && err.code === 'firebase_token_stale'
  );

  // Expired ID token error mapped cleanly
  await assert.rejects(
    () =>
      verifyFirebaseIdToken('d'.repeat(40), {
        verifier: async () => {
          const e = new Error('expired');
          e.code = 'auth/id-token-expired';
          throw e;
        },
      }),
    (err) => err.status === 401 && err.code === 'firebase_token_expired'
  );

  // Revoked ID token error mapped cleanly
  await assert.rejects(
    () =>
      verifyFirebaseIdToken('e'.repeat(40), {
        verifier: async () => {
          const e = new Error('revoked');
          e.code = 'auth/id-token-revoked';
          throw e;
        },
      }),
    (err) => err.status === 401 && err.code === 'firebase_token_revoked'
  );

  // Non-Indian mobile rejected
  await assert.rejects(
    () =>
      verifyFirebaseIdToken('f'.repeat(40), {
        verifier: async () => ({
          uid: 'uid_us',
          phone_number: '+14155552671',
          auth_time: nowSec,
          firebase: { sign_in_provider: 'phone' },
        }),
      }),
    (err) => err.status === 400 && err.code === 'firebase_invalid_phone'
  );
});

async function withMockedFirebaseServer(tokenMap, fn) {
  process.env.JWT_SECRET =
    process.env.JWT_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef';

  const customers = [];
  const usedTokens = new Set();
  const orders = [];

  const orig = {
    customerFindOne: Customer.findOne,
    customerCreate: Customer.create,
    customerExists: Customer.exists,
    customerFindById: Customer.findById,
    tokenCreate: VerifiedFirebaseToken.create,
    tokenFindOne: VerifiedFirebaseToken.findOne,
    tokenDeleteOne: VerifiedFirebaseToken.deleteOne,
    rateFindOneAndUpdate: RateLimitBucket.findOneAndUpdate,
    orderCountDocuments: Order.countDocuments,
  };

  function wrapCustomer(data) {
    const doc = {
      _id: data._id || `cust_${customers.length + 1}`,
      createdAt: new Date(),
      tokenVersion: 0,
      addresses: [],
      wishlist: [],
      cart: [],
      ...data,
      async save() {
        const idx = customers.findIndex((c) => String(c._id) === String(this._id));
        if (idx >= 0) customers[idx] = this;
        return this;
      },
    };
    return doc;
  }

  function matchesCustomer(c, filter = {}) {
    if (Array.isArray(filter.$or)) {
      return filter.$or.some((sub) => matchesCustomer(c, sub));
    }
    for (const [k, v] of Object.entries(filter)) {
      if (k === '_id' && v && typeof v === 'object' && '$ne' in v) {
        if (String(c._id) === String(v.$ne)) return false;
        continue;
      }
      if (c[k] !== v) return false;
    }
    return true;
  }

  // Mock Firebase Admin token verification strictly for this test
  setFirebaseTokenVerifierForTests(async (token) => {
    const entry = tokenMap.get(token);
    if (!entry) {
      const e = new Error('Invalid token');
      e.code = 'auth/invalid-id-token';
      throw e;
    }
    if (entry instanceof Error) throw entry;
    return entry;
  });

  Customer.findOne = (filter = {}) =>
    createQueryChain(customers.find((c) => matchesCustomer(c, filter)) || null);
  Customer.create = async (data) => {
    const doc = wrapCustomer(data);
    customers.push(doc);
    return doc;
  };
  Customer.exists = async (filter = {}) =>
    customers.some((c) => matchesCustomer(c, filter)) ? { _id: 'exists' } : null;
  Customer.findById = (id) =>
    createQueryChain(customers.find((c) => String(c._id) === String(id)) || null);

  VerifiedFirebaseToken.create = async (doc) => {
    if (usedTokens.has(doc.tokenHash)) {
      const e = new Error('Duplicate key');
      e.code = 11000;
      throw e;
    }
    usedTokens.add(doc.tokenHash);
    return doc;
  };
  VerifiedFirebaseToken.findOne = (filter = {}) =>
    createQueryChain(usedTokens.has(filter.tokenHash) ? { _id: 'used' } : null);
  VerifiedFirebaseToken.deleteOne = async (filter = {}) => {
    usedTokens.delete(filter.tokenHash);
    return { acknowledged: true };
  };
  RateLimitBucket.findOneAndUpdate = async () => ({ count: 1, expiresAt: new Date(Date.now() + 60_000) });
  Order.countDocuments = async () => orders.length;

  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await fn({ baseUrl, customers, orders, usedTokens });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    setFirebaseTokenVerifierForTests(null);
    Customer.findOne = orig.customerFindOne;
    Customer.create = orig.customerCreate;
    Customer.exists = orig.customerExists;
    Customer.findById = orig.customerFindById;
    VerifiedFirebaseToken.create = orig.tokenCreate;
    VerifiedFirebaseToken.findOne = orig.tokenFindOne;
    VerifiedFirebaseToken.deleteOne = orig.tokenDeleteOne;
    RateLimitBucket.findOneAndUpdate = orig.rateFindOneAndUpdate;
    Order.countDocuments = orig.orderCountDocuments;
  }
}

test('Firebase phone auth end-to-end flows: register, replay, spoofing, login, checkout proof, forgot password, password login', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const tokens = new Map([
    [
      'tok_reg_valid_1234567890',
      { uid: 'fb_user_1', phone_number: '+919876543210', auth_time: nowSec, exp: nowSec + 3600, firebase: { sign_in_provider: 'phone' } },
    ],
    [
      'tok_dup_valid_1234567890',
      { uid: 'fb_user_dup', phone_number: '+919876543210', auth_time: nowSec, exp: nowSec + 3600, firebase: { sign_in_provider: 'phone' } },
    ],
    [
      'tok_login_ok_12345678901',
      { uid: 'fb_user_1', phone_number: '+919876543210', auth_time: nowSec, exp: nowSec + 3600, firebase: { sign_in_provider: 'phone' } },
    ],
    [
      'tok_login_wrong_uid_1234',
      { uid: 'fb_attacker_99', phone_number: '+919876543210', auth_time: nowSec, exp: nowSec + 3600, firebase: { sign_in_provider: 'phone' } },
    ],
    [
      'tok_checkout_12345678901',
      { uid: 'fb_checkout_1', phone_number: '+919876543211', auth_time: nowSec, exp: nowSec + 3600, firebase: { sign_in_provider: 'phone' } },
    ],
    [
      'tok_reset_ok_12345678901',
      { uid: 'fb_user_1', phone_number: '+919876543210', auth_time: nowSec, exp: nowSec + 3600, firebase: { sign_in_provider: 'phone' } },
    ],
    [
      'tok_reset_unknown_123456',
      { uid: 'fb_unknown_77', phone_number: '+919999888877', auth_time: nowSec, exp: nowSec + 3600, firebase: { sign_in_provider: 'phone' } },
    ],
  ]);

  await withMockedFirebaseServer(tokens, async ({ baseUrl, customers, orders }) => {
    // 1. Reject registration when frontend spoofs a different mobile number
    const spoofRes = await fetch(`${baseUrl}/api/auth/register/firebase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_reg_valid_1234567890',
      },
      body: JSON.stringify({
        name: 'Aisha Kapoor',
        email: 'aisha@example.com',
        mobile: '9111111111',
        password: 'Password1',
      }),
    });
    assert.equal(spoofRes.status, 403);
    assert.equal(customers.length, 0);

    // 2. Register new customer with verified Firebase token
    const regRes = await fetch(`${baseUrl}/api/auth/register/firebase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_reg_valid_1234567890',
      },
      body: JSON.stringify({
        name: 'Aisha Kapoor',
        email: 'aisha@example.com',
        password: 'Password1',
      }),
    });
    assert.equal(regRes.status, 201);
    assert.ok(regRes.headers.get('set-cookie')?.includes('bloom_customer_token='));
    const regData = await regRes.json();
    assert.equal(regData.customer.mobile, '9876543210');
    assert.equal(regData.customer.phoneVerified, true);
    assert.equal(regData.customer.firebaseUid, 'fb_user_1');
    assert.equal(verifyPassword('Password1', customers[0].passwordHash), true);

    // 3. Duplicate registration rejected
    const dupRes = await fetch(`${baseUrl}/api/auth/register/firebase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_dup_valid_1234567890',
      },
      body: JSON.stringify({
        name: 'Duplicate User',
        email: 'dup@example.com',
        password: 'Password1',
      }),
    });
    assert.equal(dupRes.status, 409);
    assert.equal(customers.length, 1);

    // 4. Existing customer OTP login succeeds & does not create duplicate
    const loginRes = await fetch(`${baseUrl}/api/auth/login/firebase`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_login_ok_12345678901' },
    });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.headers.get('set-cookie')?.includes('bloom_customer_token='));
    assert.equal(customers.length, 1);

    // 5. Replaying same Firebase ID token is rejected
    const replayRes = await fetch(`${baseUrl}/api/auth/login/firebase`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_login_ok_12345678901' },
    });
    assert.equal(replayRes.status, 409);

    // 6. Unauthorized account linking (different Firebase UID) is rejected
    const hijackRes = await fetch(`${baseUrl}/api/auth/login/firebase`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_login_wrong_uid_1234' },
    });
    assert.equal(hijackRes.status, 409);

    // 7. Existing email/password login still works
    const pwdLoginRes = await fetch(`${baseUrl}/api/auth/login/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'aisha@example.com', password: 'Password1' }),
    });
    assert.equal(pwdLoginRes.status, 200);

    // 8. Checkout mobile verification issues proof token (no login cookie, no order created)
    const coRes = await fetch(`${baseUrl}/api/checkout/verify-mobile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_checkout_12345678901',
      },
      body: JSON.stringify({ mobile: '9876543211' }),
    });
    assert.equal(coRes.status, 200);
    assert.ok(!(coRes.headers.get('set-cookie') || '').includes('bloom_customer_token='));
    const coData = await coRes.json();
    assert.equal(coData.verified, true);
    assert.equal(coData.mobile, '9876543211');
    assert.ok(coData.checkoutVerificationToken);
    assert.equal(orders.length, 0);
    const decodedProof = verifyCheckoutVerificationToken(coData.checkoutVerificationToken, {
      expectedPhone: '9876543211',
    });
    assert.equal(decodedProof.phone, '9876543211');

    // 9. Forgot password resets password & bumps tokenVersion (invalidating existing JWTs)
    const prevTv = customers[0].tokenVersion;
    const resetRes = await fetch(`${baseUrl}/api/auth/password/reset/firebase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_reset_ok_12345678901',
      },
      body: JSON.stringify({ newPassword: 'NewPassword2' }),
    });
    assert.equal(resetRes.status, 200);
    const resetData = await resetRes.json();
    assert.equal(customers[0].tokenVersion, prevTv + 1);
    assert.equal(verifyPassword('NewPassword2', customers[0].passwordHash), true);
    assert.equal(verifyPassword('Password1', customers[0].passwordHash), false);

    // 10. Forgot password for unknown phone returns identical generic response (no account enumeration)
    const unknownResetRes = await fetch(`${baseUrl}/api/auth/password/reset/firebase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_reset_unknown_123456',
      },
      body: JSON.stringify({ newPassword: 'NewPassword2' }),
    });
    assert.equal(unknownResetRes.status, 200);
    const unknownResetData = await unknownResetRes.json();
    assert.equal(unknownResetData.message, resetData.message);

    // 11. Removed OTP Flow endpoint returns 404
    const oldOtpRes = await fetch(`${baseUrl}/api/auth/otp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'login', mobile: '9876543210' }),
    });
    assert.equal(oldOtpRes.status, 404);
    const oldBalRes = await fetch(`${baseUrl}/api/admin/otp-balance`);
    assert.equal(oldBalRes.status, 404);
  });
});
