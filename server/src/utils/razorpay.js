import crypto from 'node:crypto';

const RAZORPAY_API_BASE = 'https://api.razorpay.com/v1';

const PLACEHOLDER_VALUES = new Set([
  'rzp_test_your_key_id',
  'your_razorpay_key_id',
  'your_razorpay_key_secret',
  'your_razorpay_webhook_secret',
]);

function readCleanEnv(name) {
  const val = process.env[name]?.trim() || '';
  if (!val) return '';
  if (PLACEHOLDER_VALUES.has(val.toLowerCase()) || /^your[-_]/i.test(val)) {
    return '';
  }
  return val;
}

export function getRazorpayConfig() {
  const keyId = readCleanEnv('RAZORPAY_KEY_ID');
  const keySecret = readCleanEnv('RAZORPAY_KEY_SECRET');
  const webhookSecret = readCleanEnv('RAZORPAY_WEBHOOK_SECRET');
  return {
    keyId,
    keySecret,
    webhookSecret,
    enabled: Boolean(keyId && keySecret),
  };
}

export function isRazorpayConfigured() {
  return getRazorpayConfig().enabled;
}

export async function createRazorpayOrder({ amountPaise, currency = 'INR', receipt, notes = {} }) {
  const { keyId, keySecret, enabled } = getRazorpayConfig();
  if (!enabled) {
    const err = new Error('Razorpay is not configured on the server.');
    err.status = 503;
    throw err;
  }

  const amount = Math.round(Number(amountPaise));
  if (!Number.isFinite(amount) || amount < 100) {
    const err = new Error('Order amount must be at least ₹1 for online payment.');
    err.status = 400;
    throw err;
  }

  const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const res = await fetch(`${RAZORPAY_API_BASE}/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${authHeader}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount,
      currency,
      receipt: String(receipt).slice(0, 40),
      notes,
    }),
    signal: AbortSignal.timeout(15_000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = data?.error?.description || data?.error?.reason || `Razorpay API error (${res.status})`;
    const err = new Error(reason);
    err.status = res.status >= 400 && res.status < 500 ? 400 : 502;
    throw err;
  }

  return data;
}

function timingSafeHexEqual(expectedHex, receivedHex) {
  if (!expectedHex || !receivedHex || typeof receivedHex !== 'string') return false;
  const cleanReceived = receivedHex.trim();
  if (!/^[a-f0-9]+$/i.test(cleanReceived) || expectedHex.length !== cleanReceived.length) {
    return false;
  }
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(cleanReceived, 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifyRazorpaySignature({
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature,
  keySecret = getRazorpayConfig().keySecret,
}) {
  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature || !keySecret) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');

  return timingSafeHexEqual(expected, razorpaySignature);
}

export function verifyRazorpayWebhookSignature({
  rawBody,
  signature,
  webhookSecret = getRazorpayConfig().webhookSecret,
}) {
  if (!rawBody || !signature || !webhookSecret) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest('hex');

  return timingSafeHexEqual(expected, signature);
}
