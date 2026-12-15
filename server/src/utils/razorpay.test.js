import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getRazorpayConfig,
  isRazorpayConfigured,
  verifyRazorpaySignature,
  verifyRazorpayWebhookSignature,
} from './razorpay.js';

test('treats placeholder Razorpay env values as unconfigured', () => {
  const prevId = process.env.RAZORPAY_KEY_ID;
  const prevSecret = process.env.RAZORPAY_KEY_SECRET;
  const prevWebhook = process.env.RAZORPAY_WEBHOOK_SECRET;

  try {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_your_key_id';
    process.env.RAZORPAY_KEY_SECRET = 'your_razorpay_key_secret';
    delete process.env.RAZORPAY_WEBHOOK_SECRET;

    assert.equal(isRazorpayConfigured(), false);
    assert.deepEqual(getRazorpayConfig(), {
      keyId: '',
      keySecret: '',
      webhookSecret: '',
      enabled: false,
    });

    process.env.RAZORPAY_KEY_ID = 'rzp_test_1234567890';
    process.env.RAZORPAY_KEY_SECRET = 'secret_abc_123';
    process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test_999';

    assert.equal(isRazorpayConfigured(), true);
    assert.deepEqual(getRazorpayConfig(), {
      keyId: 'rzp_test_1234567890',
      keySecret: 'secret_abc_123',
      webhookSecret: 'whsec_test_999',
      enabled: true,
    });
  } finally {
    if (prevId === undefined) delete process.env.RAZORPAY_KEY_ID;
    else process.env.RAZORPAY_KEY_ID = prevId;
    if (prevSecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
    else process.env.RAZORPAY_KEY_SECRET = prevSecret;
    if (prevWebhook === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = prevWebhook;
  }
});

test('verifies valid Razorpay payment signatures and rejects tampered or malformed inputs', () => {
  const secret = 'rzp_secret_test_key_987';
  const orderId = 'order_Q123456789';
  const paymentId = 'pay_Q987654321';
  const validSig = crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  assert.equal(
    verifyRazorpaySignature({
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: validSig,
      keySecret: secret,
    }),
    true
  );

  // Tampered payment ID
  assert.equal(
    verifyRazorpaySignature({
      razorpayOrderId: orderId,
      razorpayPaymentId: 'pay_tampered',
      razorpaySignature: validSig,
      keySecret: secret,
    }),
    false
  );

  // Malformed non-hex or wrong-length signature
  assert.equal(
    verifyRazorpaySignature({
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: 'not-a-valid-hex-signature',
      keySecret: secret,
    }),
    false
  );

  assert.equal(
    verifyRazorpaySignature({
      razorpayOrderId: '',
      razorpayPaymentId: paymentId,
      razorpaySignature: validSig,
      keySecret: secret,
    }),
    false
  );
});

test('verifies Razorpay webhook HMAC-SHA256 signatures safely', () => {
  const webhookSecret = 'whsec_test_secret_123';
  const rawBody = Buffer.from(JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1' } } } }));
  const validSig = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');

  assert.equal(
    verifyRazorpayWebhookSignature({
      rawBody,
      signature: validSig,
      webhookSecret,
    }),
    true
  );

  assert.equal(
    verifyRazorpayWebhookSignature({
      rawBody: Buffer.from('{"event":"tampered"}'),
      signature: validSig,
      webhookSecret,
    }),
    false
  );
});
