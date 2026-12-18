import crypto from 'node:crypto';
import {
  FULFILMENT_METHODS,
  isSelfPickupPinCode,
  SELF_PICKUP_PIN_CODE,
} from '../config/fulfilment.js';

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const DEFAULT_BASE_URL = 'https://bookmydocket.com';

let cachedToken = '';
let cachedTokenExpiresAt = 0;
let inFlightAuthPromise = null;

function isConfiguredValue(value) {
  const v = value?.trim();
  if (!v) return false;
  return !/^your[-_]/i.test(v) && !/^replace[-_]/i.test(v);
}

export function getBookMyDocketConfig() {
  const baseUrl = (process.env.BOOKMYDOCKET_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/$/, '');
  const email = isConfiguredValue(process.env.BOOKMYDOCKET_EMAIL)
    ? process.env.BOOKMYDOCKET_EMAIL.trim()
    : '';
  const password = isConfiguredValue(process.env.BOOKMYDOCKET_PASSWORD)
    ? process.env.BOOKMYDOCKET_PASSWORD
    : '';
  const apiKey = isConfiguredValue(process.env.BOOKMYDOCKET_API_KEY)
    ? process.env.BOOKMYDOCKET_API_KEY.trim()
    : '';
  const apiSecret = isConfiguredValue(process.env.BOOKMYDOCKET_API_SECRET)
    ? process.env.BOOKMYDOCKET_API_SECRET.trim()
    : '';

  return {
    baseUrl,
    email,
    password,
    apiKey,
    apiSecret,
    pickupLocation: process.env.BOOKMYDOCKET_PICKUP_LOCATION?.trim() || 'Primary',
    webhookSecret: isConfiguredValue(process.env.BOOKMYDOCKET_WEBHOOK_SECRET)
      ? process.env.BOOKMYDOCKET_WEBHOOK_SECRET.trim()
      : '',
    authPath: process.env.BOOKMYDOCKET_AUTH_PATH?.trim() || '/api/v1/auth/login',
    shipmentPath: process.env.BOOKMYDOCKET_SHIPMENT_PATH?.trim() || '/api/v1/shipments',
    trackPath: process.env.BOOKMYDOCKET_TRACK_PATH?.trim() || '/api/v1/shipments/track',
    cancelPath: process.env.BOOKMYDOCKET_CANCEL_PATH?.trim() || '/api/v1/shipments/cancel',
  };
}

export function isBookMyDocketConfigured() {
  const cfg = getBookMyDocketConfig();
  return Boolean((cfg.email && cfg.password) || (cfg.apiKey && cfg.apiSecret));
}

export function clearBookMyDocketTokenCache() {
  cachedToken = '';
  cachedTokenExpiresAt = 0;
  inFlightAuthPromise = null;
}

export function normalizeParcelDimensions(items = [], overrides = {}) {
  const totalWeightGrams = Math.max(
    50,
    Math.round(
      Number(overrides.weightGrams) ||
        items.reduce((sum, item) => {
          const itemWeight = Math.max(50, Math.round(Number(item.weightGrams) || 500));
          const qty = Math.max(1, Math.round(Number(item.qty) || 1));
          return sum + itemWeight * qty;
        }, 0) ||
        500
    )
  );

  const lengthCm = Math.max(1, Math.round(Number(overrides.lengthCm) || 30));
  const widthCm = Math.max(1, Math.round(Number(overrides.widthCm) || 25));
  const heightCm = Math.max(1, Math.round(Number(overrides.heightCm) || 5));

  return {
    weightGrams: totalWeightGrams,
    dimensionsCm: {
      length: lengthCm,
      width: widthCm,
      height: heightCm,
    },
  };
}

function buildApiError(status, payload, requestId) {
  const rawMessage =
    payload?.message || payload?.error || payload?.detail || `BookMyDocket API error (${status})`;

  let message = rawMessage;
  let code = 'BOOKMYDOCKET_ERROR';

  if (status === 402) {
    code = 'INSUFFICIENT_WALLET_BALANCE';
    message =
      'BookMyDocket wallet balance is below the ₹200 minimum. Please recharge your BookMyDocket wallet and try again.';
  } else if (status === 403) {
    code = 'KYC_OR_AUTH_FORBIDDEN';
    message =
      'BookMyDocket KYC verification or account authorization is incomplete. Please complete KYC in your BookMyDocket account.';
  } else if (status === 422) {
    code = 'COURIER_VALIDATION_ERROR';
    message = `BookMyDocket validation failed: ${rawMessage}`;
  }

  const err = new Error(message);
  err.status = status >= 400 && status < 600 ? status : 502;
  err.code = code;
  err.requestId = requestId;
  err.details = payload;
  return err;
}

async function authenticateBookMyDocket(fetchImpl = fetch) {
  const cfg = getBookMyDocketConfig();
  if (!isBookMyDocketConfigured()) {
    const err = new Error(
      'BookMyDocket API credentials are not configured. Set BOOKMYDOCKET_EMAIL/BOOKMYDOCKET_PASSWORD (or BOOKMYDOCKET_API_KEY/BOOKMYDOCKET_API_SECRET) in server/.env.'
    );
    err.status = 503;
    err.code = 'BOOKMYDOCKET_NOT_CONFIGURED';
    throw err;
  }

  const requestId = `bmd-auth-${crypto.randomUUID()}`;
  const authBody =
    cfg.apiKey && cfg.apiSecret
      ? { api_key: cfg.apiKey, api_secret: cfg.apiSecret }
      : { email: cfg.email, password: cfg.password };

  const res = await fetchImpl(`${cfg.baseUrl}${cfg.authPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
    },
    body: JSON.stringify(authBody),
  });

  const data = await res.json().catch(() => ({}));
  const resRequestId = res.headers?.get?.('x-request-id') || data?.request_id || requestId;

  if (!res.ok) {
    console.warn(`[BookMyDocket] Auth failed (${res.status}) request_id=${resRequestId}`);
    throw buildApiError(res.status, data, resRequestId);
  }

  const token = data?.token || data?.access_token || data?.data?.token || '';
  if (!token) {
    const err = new Error('BookMyDocket authentication succeeded without returning a token.');
    err.status = 502;
    err.requestId = resRequestId;
    throw err;
  }

  const expiresInSec = Number(data?.expires_in || 0);
  const ttlMs = expiresInSec > 0 ? expiresInSec * 1000 : TOKEN_TTL_MS;
  cachedToken = token;
  cachedTokenExpiresAt = Date.now() + Math.max(60_000, ttlMs - TOKEN_REFRESH_BUFFER_MS);
  console.info(`[BookMyDocket] Token cached request_id=${resRequestId}`);
  return token;
}

export async function getBookMyDocketToken({ forceRefresh = false, fetchImpl = fetch } = {}) {
  if (!forceRefresh && cachedToken && Date.now() < cachedTokenExpiresAt) {
    return cachedToken;
  }

  if (inFlightAuthPromise) {
    return inFlightAuthPromise;
  }

  inFlightAuthPromise = authenticateBookMyDocket(fetchImpl).finally(() => {
    inFlightAuthPromise = null;
  });
  return inFlightAuthPromise;
}

async function requestWithAuth(path, { method = 'POST', body, fetchImpl = fetch } = {}) {
  const cfg = getBookMyDocketConfig();
  let lastRequestId = '';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getBookMyDocketToken({
      forceRefresh: attempt > 0,
      fetchImpl,
    });
    const requestId = `bmd-${crypto.randomUUID()}`;
    lastRequestId = requestId;

    const res = await fetchImpl(`${cfg.baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'X-Request-Id': requestId,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const data = await res.json().catch(() => ({}));
    const resRequestId = res.headers?.get?.('x-request-id') || data?.request_id || requestId;
    lastRequestId = resRequestId;

    if (res.status === 401 && attempt === 0) {
      console.warn(`[BookMyDocket] 401 received, refreshing token and retrying request_id=${resRequestId}`);
      clearBookMyDocketTokenCache();
      continue;
    }

    if (!res.ok) {
      console.warn(`[BookMyDocket] ${method} ${path} failed (${res.status}) request_id=${resRequestId}`);
      throw buildApiError(res.status, data, resRequestId);
    }

    console.info(`[BookMyDocket] ${method} ${path} ok request_id=${resRequestId}`);
    return { data, requestId: resRequestId };
  }

  const err = new Error('BookMyDocket authentication failed after retry.');
  err.status = 401;
  err.requestId = lastRequestId;
  throw err;
}

export async function createBookMyDocketShipment(order, overrides = {}, { fetchImpl = fetch } = {}) {
  if (!order) {
    const err = new Error('Order is required.');
    err.status = 400;
    throw err;
  }

  if (
    order.fulfilmentMethod === FULFILMENT_METHODS.SELF_PICKUP ||
    isSelfPickupPinCode(order.pinCode)
  ) {
    const err = new Error(
      `BookMyDocket shipping cannot be used for Kaithal (${SELF_PICKUP_PIN_CODE}) self-pickup orders.`
    );
    err.status = 400;
    throw err;
  }

  const cfg = getBookMyDocketConfig();
  const parcel = normalizeParcelDimensions(order.items, overrides);

  const payload = {
    order_id: order.orderNumber,
    pickup_location: cfg.pickupLocation,
    payment_mode: order.paymentMethod === 'COD' ? 'COD' : 'PREPAID',
    cod_amount: order.paymentMethod === 'COD' ? Number(order.total || 0) : 0,
    order_amount: Number(order.total || 0),
    weight_grams: parcel.weightGrams,
    length_cm: parcel.dimensionsCm.length,
    width_cm: parcel.dimensionsCm.width,
    height_cm: parcel.dimensionsCm.height,
    consignee: {
      name: order.customerName,
      phone: order.phone,
      email: order.email,
      address: order.address,
      city: order.city,
      pincode: order.pinCode,
    },
    items: (order.items || []).map((item) => ({
      name: item.name,
      sku: String(item.productId),
      qty: Number(item.qty || 1),
      price: Number(item.price || 0),
      weight_grams: Math.max(50, Math.round(Number(item.weightGrams) || 500)),
    })),
  };

  const { data, requestId } = await requestWithAuth(cfg.shipmentPath, {
    method: 'POST',
    body: payload,
    fetchImpl,
  });

  const shipment = data?.data || data;
  return {
    awbNumber: String(shipment?.awb_number || shipment?.awb || '').trim(),
    courierName: String(shipment?.courier_name || shipment?.courier || 'BookMyDocket').trim(),
    labelUrl: String(shipment?.label_url || '').trim(),
    trackingUrl: String(shipment?.tracking_url || '').trim(),
    shipmentId: String(shipment?.shipment_id || shipment?.id || '').trim(),
    trackingStatus: String(shipment?.status || 'booked').trim(),
    requestId: String(data?.request_id || requestId),
    parcel,
  };
}

export async function trackBookMyDocketShipment(awbNumber, { fetchImpl = fetch } = {}) {
  const cleanAwb = String(awbNumber || '').trim();
  if (!cleanAwb) {
    const err = new Error('AWB number is required to track shipment.');
    err.status = 400;
    throw err;
  }

  const cfg = getBookMyDocketConfig();
  const trackUrl = `${cfg.trackPath}?awb=${encodeURIComponent(cleanAwb)}`;
  const { data, requestId } = await requestWithAuth(trackUrl, {
    method: 'GET',
    fetchImpl,
  });

  const info = data?.data || data;
  return {
    awbNumber: cleanAwb,
    courierName: String(info?.courier_name || info?.courier || '').trim(),
    trackingStatus: String(info?.status || info?.current_status || '').trim(),
    trackingUrl: String(info?.tracking_url || '').trim(),
    checkpoints: Array.isArray(info?.checkpoints || info?.scans)
      ? info.checkpoints || info.scans
      : [],
    requestId: String(data?.request_id || requestId),
  };
}

export function verifyBookMyDocketWebhookSecret(headers = {}) {
  const cfg = getBookMyDocketConfig();
  if (!cfg.webhookSecret) return true;

  const provided = String(
    headers['x-webhook-secret'] ||
      headers['x-bmd-secret'] ||
      headers['x-bmd-signature'] ||
      ''
  ).trim();

  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(cfg.webhookSecret);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function mapBookMyDocketStatusToOrderStatus(rawStatus) {
  const normalized = String(rawStatus || '').trim().toLowerCase();
  if (['delivered', 'completed', 'dlvd'].includes(normalized)) return 'delivered';
  if (['cancelled', 'canceled', 'rto_delivered', 'rto'].includes(normalized)) return 'cancelled';
  if (['shipped', 'in_transit', 'in transit', 'out_for_delivery', 'out for delivery', 'picked_up', 'manifested', 'booked'].includes(normalized)) {
    return 'shipped';
  }
  return null;
}
