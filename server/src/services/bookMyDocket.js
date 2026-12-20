import crypto from 'node:crypto';
import {
  FULFILMENT_METHODS,
  isSelfPickupPinCode,
  SELF_PICKUP_PIN_CODE,
} from '../config/fulfilment.js';

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const PICKUP_CACHE_TTL_MS = 60 * 60 * 1000;
const DEFAULT_BASE_URL = 'https://www.bookmydocket.com';

let cachedToken = '';
let cachedTokenExpiresAt = 0;
let inFlightAuthPromise = null;
let cachedPickupAddressId = '';
let cachedPickupExpiresAt = 0;
let inFlightPickupPromise = null;

function isConfiguredValue(value) {
  const v = value?.trim();
  if (!v) return false;
  return !/^your[-_]/i.test(v) && !/^replace[-_]/i.test(v);
}

function normalizeBaseUrl(rawUrl) {
  let url = String(rawUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  url = url.replace(/\/api\/v1$/i, '');
  // https://bookmydocket.com returns 308 -> https://www.bookmydocket.com, and Node's
  // fetch() strips the Authorization header on cross-origin redirects.
  if (/^https?:\/\/bookmydocket\.com$/i.test(url)) {
    url = 'https://www.bookmydocket.com';
  }
  return url;
}

function normalizeShipmentPath(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean || clean === '/api/v1/shipments' || clean === '/api/v1/shipments/') {
    return '/api/v1/shipments/book';
  }
  return clean;
}

export function getBookMyDocketConfig() {
  const baseUrl = normalizeBaseUrl(
    process.env.BMD_BASE_URL?.trim() ||
      process.env.BOOKMYDOCKET_BASE_URL?.trim() ||
      DEFAULT_BASE_URL
  );
  const rawEmail = process.env.BMD_EMAIL ?? process.env.BOOKMYDOCKET_EMAIL;
  const rawPassword = process.env.BMD_PASSWORD ?? process.env.BOOKMYDOCKET_PASSWORD;
  const rawPickupPincode =
    process.env.BMD_PICKUP_PINCODE ||
    process.env.BMD_DEFAULT_PICKUP_PINCODE ||
    process.env.BOOKMYDOCKET_PICKUP_PINCODE ||
    SELF_PICKUP_PIN_CODE;
  const rawPickupAddressId =
    process.env.BMD_PICKUP_ADDRESS_ID ?? process.env.BOOKMYDOCKET_PICKUP_ADDRESS_ID;
  const rawWebhookSecret =
    process.env.BMD_WEBHOOK_SECRET ?? process.env.BOOKMYDOCKET_WEBHOOK_SECRET;

  return {
    baseUrl,
    email: isConfiguredValue(rawEmail) ? rawEmail.trim() : '',
    password: isConfiguredValue(rawPassword) ? rawPassword : '',
    pickupPincode: String(rawPickupPincode || SELF_PICKUP_PIN_CODE).replace(/\D/g, '').slice(0, 6) || SELF_PICKUP_PIN_CODE,
    pickupAddressId: isConfiguredValue(rawPickupAddressId) ? rawPickupAddressId.trim() : '',
    pickupLocation:
      process.env.BMD_PICKUP_LOCATION?.trim() ||
      process.env.BOOKMYDOCKET_PICKUP_LOCATION?.trim() ||
      'Primary',
    webhookSecret: isConfiguredValue(rawWebhookSecret) ? rawWebhookSecret.trim() : '',
    healthPath: '/api/v1/health',
    authPath:
      process.env.BMD_AUTH_PATH?.trim() ||
      process.env.BOOKMYDOCKET_AUTH_PATH?.trim() ||
      '/api/v1/auth/login',
    walletPath: '/api/v1/wallet/balance',
    pickupListPath: '/api/v1/pickup-addresses/list',
    serviceabilityPath: '/api/v1/shipments/check-serviceability',
    orderCreatePath: '/api/v1/orders/create',
    bookPath: normalizeShipmentPath(
      process.env.BMD_BOOK_PATH ||
        process.env.BOOKMYDOCKET_BOOK_PATH ||
        process.env.BOOKMYDOCKET_SHIPMENT_PATH
    ),
    trackPath:
      process.env.BMD_TRACK_PATH?.trim() ||
      process.env.BOOKMYDOCKET_TRACK_PATH?.trim() ||
      '/api/v1/shipments/track',
    cancelPath:
      process.env.BMD_CANCEL_PATH?.trim() ||
      process.env.BOOKMYDOCKET_CANCEL_PATH?.trim() ||
      '/api/v1/shipments/cancel',
  };
}

export function isBookMyDocketConfigured() {
  const cfg = getBookMyDocketConfig();
  return Boolean(cfg.email && cfg.password);
}

export function clearBookMyDocketTokenCache() {
  cachedToken = '';
  cachedTokenExpiresAt = 0;
  inFlightAuthPromise = null;
}

export function clearBookMyDocketPickupCache() {
  cachedPickupAddressId = '';
  cachedPickupExpiresAt = 0;
  inFlightPickupPromise = null;
}

export function inferIndianStateFromPinCode(rawPinCode) {
  const pin = String(rawPinCode || '').replace(/\D/g, '');
  if (pin.length !== 6) return '';

  const p3 = Number(pin.slice(0, 3));
  const p2 = Number(pin.slice(0, 2));

  if (p3 === 160) return 'Chandigarh';
  if (p3 === 403) return 'Goa';
  if (p3 === 605) return 'Puducherry';
  if (p3 === 682) return 'Kerala';
  if (p3 === 744) return 'Andaman and Nicobar Islands';
  if (p3 === 790 || p3 === 791 || p3 === 792) return 'Arunachal Pradesh';
  if (p3 === 793 || p3 === 794) return 'Meghalaya';
  if (p3 === 795) return 'Manipur';
  if (p3 === 796) return 'Mizoram';
  if (p3 === 797 || p3 === 798) return 'Nagaland';
  if (p3 === 799) return 'Tripura';
  if (p3 === 737) return 'Sikkim';
  if (p3 === 396) return 'Dadra and Nagar Haveli and Daman and Diu';
  if (p3 === 194) return 'Ladakh';
  if (p3 >= 244 && p3 <= 249) return 'Uttarakhand';
  if (p3 >= 262 && p3 <= 263) return 'Uttarakhand';

  if (p2 === 11) return 'Delhi';
  if (p2 >= 12 && p2 <= 13) return 'Haryana';
  if (p2 >= 14 && p2 <= 16) return 'Punjab';
  if (p2 === 17) return 'Himachal Pradesh';
  if (p2 >= 18 && p2 <= 19) return 'Jammu and Kashmir';
  if (p2 >= 20 && p2 <= 28) return 'Uttar Pradesh';
  if (p2 >= 30 && p2 <= 34) return 'Rajasthan';
  if (p2 >= 36 && p2 <= 39) return 'Gujarat';
  if (p2 >= 40 && p2 <= 44) return 'Maharashtra';
  if (p2 >= 45 && p2 <= 48) return 'Madhya Pradesh';
  if (p2 === 49) return 'Chhattisgarh';
  if (p2 === 50) return 'Telangana';
  if (p2 >= 51 && p2 <= 53) return 'Andhra Pradesh';
  if (p2 >= 56 && p2 <= 59) return 'Karnataka';
  if (p2 >= 60 && p2 <= 64) return 'Tamil Nadu';
  if (p2 >= 67 && p2 <= 69) return 'Kerala';
  if (p2 >= 70 && p2 <= 74) return 'West Bengal';
  if (p2 >= 75 && p2 <= 77) return 'Odisha';
  if (p2 === 78) return 'Assam';
  if (p2 >= 80 && p2 <= 82) return 'Bihar';
  if (p2 === 83) return 'Jharkhand';
  if (p2 >= 84 && p2 <= 85) return 'Bihar';

  return '';
}

export function normalizeParcelDimensions(items = [], overrides = {}) {
  const explicitWeight = overrides.weightGrams ?? overrides.weight;
  const computedWeight = items.reduce((sum, item) => {
    const itemWeight = Math.max(50, Math.round(Number(item.weightGrams ?? item.weight) || 500));
    const qty = Math.max(1, Math.round(Number(item.qty ?? item.quantity) || 1));
    return sum + itemWeight * qty;
  }, 0);

  const totalWeightGrams = Math.max(
    50,
    Math.round(Number(explicitWeight) || computedWeight || 500)
  );

  // BookMyDocket v1 default box dimensions: 10 x 10 x 5 cm
  const lengthCm = Math.max(1, Math.round(Number(overrides.lengthCm ?? overrides.length) || 10));
  const breadthCm = Math.max(
    1,
    Math.round(Number(overrides.breadthCm ?? overrides.widthCm ?? overrides.breadth ?? overrides.width) || 10)
  );
  const heightCm = Math.max(1, Math.round(Number(overrides.heightCm ?? overrides.height) || 5));

  return {
    weightGrams: totalWeightGrams,
    dimensionsCm: {
      length: lengthCm,
      breadth: breadthCm,
      height: heightCm,
    },
  };
}

function buildApiError(status, payload, requestId) {
  const rawMessage =
    payload?.message || payload?.error || payload?.detail || `BookMyDocket API error (${status})`;

  let message = rawMessage;
  let code = 'BOOKMYDOCKET_ERROR';

  if (status === 401) {
    code = 'BOOKMYDOCKET_UNAUTHORIZED';
    message = `BookMyDocket authentication failed: ${rawMessage}`;
  } else if (status === 402) {
    code = 'INSUFFICIENT_WALLET_BALANCE';
    message =
      'BookMyDocket wallet balance is below the ₹200 minimum. Please recharge at https://www.bookmydocket.com/seller/wallet and try again.';
  } else if (status === 403) {
    code = 'KYC_OR_AUTH_FORBIDDEN';
    message =
      'BookMyDocket KYC verification or account authorization is incomplete. Please complete KYC in your BookMyDocket account.';
  } else if (status === 409) {
    code = 'DUPLICATE_ORDER_ID';
    message = `BookMyDocket order already exists: ${rawMessage}`;
  } else if (status === 422) {
    code = 'COURIER_VALIDATION_ERROR';
    message = `BookMyDocket courier validation failed: ${rawMessage}`;
  } else if (status === 429) {
    code = 'RATE_LIMIT_EXCEEDED';
    message = 'BookMyDocket rate limit reached (60 requests/min). Please retry shortly.';
  }

  const err = new Error(message);
  err.status = status >= 400 && status < 600 ? status : 502;
  err.code = code;
  err.requestId = requestId;
  err.details = payload;
  return err;
}

function extractRequestId(res, payload, fallbackId) {
  return res?.headers?.get?.('x-request-id') || payload?.request_id || fallbackId;
}

export async function checkBookMyDocketHealth({ fetchImpl = fetch } = {}) {
  const cfg = getBookMyDocketConfig();
  const requestId = `bmd-health-${crypto.randomUUID()}`;
  const res = await fetchImpl(`${cfg.baseUrl}${cfg.healthPath}`, {
    method: 'GET',
    headers: { 'X-Request-Id': requestId },
  });
  const payload = await res.json().catch(() => ({}));
  const resRequestId = extractRequestId(res, payload, requestId);

  if (!res.ok) {
    console.warn(`[BookMyDocket] GET ${cfg.healthPath} failed (${res.status}) request_id=${resRequestId} message=${payload?.message || ''}`);
    throw buildApiError(res.status, payload, resRequestId);
  }

  return {
    ok: payload?.success !== false,
    statusCode: payload?.status_code ?? res.status,
    message: payload?.message || '',
    data: payload?.data || null,
    requestId: resRequestId,
  };
}

async function authenticateBookMyDocket(fetchImpl = fetch) {
  const cfg = getBookMyDocketConfig();
  if (!isBookMyDocketConfigured()) {
    const err = new Error(
      'BookMyDocket API credentials are not configured. Set BMD_EMAIL and BMD_PASSWORD in server/.env.'
    );
    err.status = 503;
    err.code = 'BOOKMYDOCKET_NOT_CONFIGURED';
    throw err;
  }

  const requestId = `bmd-auth-${crypto.randomUUID()}`;
  const res = await fetchImpl(`${cfg.baseUrl}${cfg.authPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
    },
    body: JSON.stringify({
      email: cfg.email,
      password: cfg.password,
    }),
  });

  const payload = await res.json().catch(() => ({}));
  const resRequestId = extractRequestId(res, payload, requestId);

  if (!res.ok || payload?.success === false) {
    console.warn(`[BookMyDocket] Auth failed (${res.status}) request_id=${resRequestId} message=${payload?.message || ''}`);
    throw buildApiError(res.ok ? 401 : res.status, payload, resRequestId);
  }

  const token =
    payload?.data?.token ||
    payload?.data?.access_token ||
    payload?.token ||
    payload?.access_token ||
    '';
  if (!token) {
    const err = new Error('BookMyDocket authentication succeeded without returning a token.');
    err.status = 502;
    err.requestId = resRequestId;
    throw err;
  }

  const expiresInSec = Number(payload?.data?.expires_in || payload?.expires_in || 0);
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

    const payload = await res.json().catch(() => ({}));
    const resRequestId = extractRequestId(res, payload, requestId);
    lastRequestId = resRequestId;

    if (res.status === 401 && attempt === 0) {
      console.warn(`[BookMyDocket] 401 received on ${method} ${path}, refreshing token and retrying request_id=${resRequestId}`);
      clearBookMyDocketTokenCache();
      continue;
    }

    if (!res.ok || payload?.success === false) {
      console.warn(`[BookMyDocket] ${method} ${path} failed (${res.status}) request_id=${resRequestId} message=${payload?.message || ''}`);
      throw buildApiError(res.ok ? 400 : res.status, payload, resRequestId);
    }

    console.info(`[BookMyDocket] ${method} ${path} ok (${res.status}) request_id=${resRequestId}`);
    return { payload, requestId: resRequestId };
  }

  const err = new Error('BookMyDocket authentication failed after retry.');
  err.status = 401;
  err.code = 'BOOKMYDOCKET_UNAUTHORIZED';
  err.requestId = lastRequestId;
  throw err;
}

export async function getBookMyDocketWalletBalance({ fetchImpl = fetch } = {}) {
  const cfg = getBookMyDocketConfig();
  const { payload, requestId } = await requestWithAuth(cfg.walletPath, {
    method: 'GET',
    fetchImpl,
  });

  const info = payload?.data || payload;
  return {
    balance: Number(info?.balance ?? 0),
    currency: String(info?.currency || 'INR'),
    minimumBalanceRequired: Number(info?.minimum_balance_required ?? 200),
    isBookingAllowed: Boolean(info?.is_booking_allowed),
    breakdown: info?.breakdown || null,
    requestId,
  };
}

export async function listBookMyDocketPickupAddresses({ fetchImpl = fetch } = {}) {
  const cfg = getBookMyDocketConfig();
  const { payload, requestId } = await requestWithAuth(cfg.pickupListPath, {
    method: 'GET',
    fetchImpl,
  });

  const rawData = payload?.data;
  const addresses = Array.isArray(rawData)
    ? rawData
    : Array.isArray(rawData?.pickup_addresses)
      ? rawData.pickup_addresses
      : Array.isArray(rawData?.addresses)
        ? rawData.addresses
        : [];

  return { addresses, total: addresses.length, requestId };
}

export async function getDefaultPickupAddressId({ forceRefresh = false, fetchImpl = fetch } = {}) {
  const cfg = getBookMyDocketConfig();
  if (cfg.pickupAddressId) return cfg.pickupAddressId;

  if (!forceRefresh && cachedPickupAddressId && Date.now() < cachedPickupExpiresAt) {
    return cachedPickupAddressId;
  }

  if (inFlightPickupPromise) {
    return inFlightPickupPromise;
  }

  inFlightPickupPromise = listBookMyDocketPickupAddresses({ fetchImpl })
    .then(({ addresses }) => {
      if (!addresses.length) return '';
      const preferred =
        addresses.find((a) => a?.is_default === true) ||
        addresses.find((a) => String(a?.pincode || '').trim() === cfg.pickupPincode) ||
        addresses[0];
      const id = String(preferred?.id || preferred?.pickup_address_id || preferred?._id || '').trim();
      if (id) {
        cachedPickupAddressId = id;
        cachedPickupExpiresAt = Date.now() + PICKUP_CACHE_TTL_MS;
      }
      return id;
    })
    .finally(() => {
      inFlightPickupPromise = null;
    });

  return inFlightPickupPromise;
}

export async function checkBookMyDocketServiceability(
  {
    pickupPincode,
    deliveryPincode,
    weightGrams = 500,
    paymentMode = 'prepaid',
    shipmentValue = 1000,
    lengthCm = 10,
    breadthCm = 10,
    heightCm = 5,
  } = {},
  { fetchImpl = fetch } = {}
) {
  const cleanDeliveryPin = String(deliveryPincode || '').replace(/\D/g, '').slice(0, 6);
  if (isSelfPickupPinCode(cleanDeliveryPin)) {
    const err = new Error(
      `Serviceability check skipped: Kaithal (${SELF_PICKUP_PIN_CODE}) is self-pickup only (₹0 shipping).`
    );
    err.status = 400;
    err.code = 'SELF_PICKUP_ONLY';
    throw err;
  }

  if (cleanDeliveryPin.length !== 6) {
    const err = new Error('A valid 6-digit delivery pincode is required.');
    err.status = 400;
    throw err;
  }

  const cfg = getBookMyDocketConfig();
  const cleanPickupPin = String(pickupPincode || cfg.pickupPincode).replace(/\D/g, '').slice(0, 6);
  const parcel = normalizeParcelDimensions([], { weightGrams, lengthCm, breadthCm, heightCm });

  const body = {
    pickup_pincode: cleanPickupPin,
    delivery_pincode: cleanDeliveryPin,
    weight: parcel.weightGrams,
    payment_mode: String(paymentMode || '').toLowerCase() === 'cod' ? 'cod' : 'prepaid',
    shipment_value: Math.max(1, Number(shipmentValue) || 1),
    length: parcel.dimensionsCm.length,
    breadth: parcel.dimensionsCm.breadth,
    height: parcel.dimensionsCm.height,
  };

  const { payload, requestId } = await requestWithAuth(cfg.serviceabilityPath, {
    method: 'POST',
    body,
    fetchImpl,
  });

  const info = payload?.data || {};
  const services = Array.isArray(info.available_services) ? info.available_services : [];

  return {
    pickupPincode: String(info.pickup_pincode || cleanPickupPin),
    deliveryPincode: String(info.delivery_pincode || cleanDeliveryPin),
    applicableWeightKg: info.applicable_weight_kg ?? null,
    availableServices: services.map((svc) => ({
      courierServiceId: String(svc?.courier_service_id || ''),
      courierName: String(svc?.courier_name || ''),
      serviceName: String(svc?.service_name || ''),
      courierType: String(svc?.courier_type || ''),
      rate: Number(svc?.rate ?? 0),
      codCharges: Number(svc?.cod_charges ?? 0),
      gst: Number(svc?.gst ?? 0),
      total: Number(svc?.total ?? 0),
      estimatedDeliveryDays: String(svc?.estimated_delivery_days || ''),
      zone: String(svc?.zone || ''),
      rating: svc?.rating ?? null,
    })),
    totalServices: Number(info.total_services ?? services.length),
    requestId,
  };
}

function assertNotSelfPickupOrder(order) {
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
    err.code = 'SELF_PICKUP_ONLY';
    throw err;
  }
}

function buildOrderAndShipmentPayload(order, overrides = {}, pickupAddressId = '') {
  const parcel = normalizeParcelDimensions(order.items, overrides);
  const resolvedState =
    String(overrides.state || order.state || '').trim() ||
    inferIndianStateFromPinCode(order.pinCode);

  if (!resolvedState) {
    const err = new Error(
      `Delivery state is required for BookMyDocket booking (PIN: ${order.pinCode || 'unknown'}).`
    );
    err.status = 400;
    throw err;
  }

  const paymentMode = order.paymentMethod === 'COD' ? 'cod' : 'prepaid';
  const payload = {
    order_id: order.orderNumber,
    order_value: Number(order.total || 0),
    payment_mode: paymentMode,
    weight: parcel.weightGrams,
    package: {
      weight: parcel.weightGrams,
      length: parcel.dimensionsCm.length,
      breadth: parcel.dimensionsCm.breadth,
      height: parcel.dimensionsCm.height,
    },
    delivery_address: {
      name: String(order.customerName || '').trim(),
      phone: String(order.phone || '').trim(),
      address: String(order.address || '').trim(),
      city: String(order.city || '').trim(),
      state: resolvedState,
      pincode: String(order.pinCode || '').trim(),
      ...(order.email ? { email: String(order.email).trim() } : {}),
    },
    products: (order.items || []).map((item) => ({
      name: String(item.name || '').trim(),
      quantity: Math.max(1, Number(item.qty ?? item.quantity ?? 1)),
      price: Number(item.price || 0),
      sku: String(item.sku || item.productId || ''),
      ...(item.hsn ? { hsn: String(item.hsn) } : {}),
    })),
    ...(pickupAddressId ? { pickup_address_id: pickupAddressId } : {}),
    ...(overrides.courierServiceId ? { courier_service_id: String(overrides.courierServiceId) } : {}),
    ...(overrides.courierName ? { courier_name: String(overrides.courierName) } : {}),
  };

  return { payload, parcel };
}

export async function createBookMyDocketOrder(order, overrides = {}, { fetchImpl = fetch } = {}) {
  assertNotSelfPickupOrder(order);
  const cfg = getBookMyDocketConfig();
  const pickupAddressId =
    String(overrides.pickupAddressId || '').trim() ||
    (await getDefaultPickupAddressId({ fetchImpl }).catch(() => ''));

  const { payload, parcel } = buildOrderAndShipmentPayload(order, overrides, pickupAddressId);
  const { payload: responsePayload, requestId } = await requestWithAuth(cfg.orderCreatePath, {
    method: 'POST',
    body: payload,
    fetchImpl,
  });

  const info = responsePayload?.data || responsePayload;
  return {
    orderId: String(info?.order_id || order.orderNumber).trim(),
    bmdOrderId: String(info?.id || info?.bmd_order_id || '').trim(),
    status: String(info?.status || 'created').trim(),
    requestId,
    parcel,
  };
}

export async function createBookMyDocketShipment(order, overrides = {}, { fetchImpl = fetch } = {}) {
  assertNotSelfPickupOrder(order);

  const cfg = getBookMyDocketConfig();
  const pickupAddressId =
    String(overrides.pickupAddressId || '').trim() ||
    (await getDefaultPickupAddressId({ fetchImpl }).catch(() => ''));

  const { payload, parcel } = buildOrderAndShipmentPayload(order, overrides, pickupAddressId);

  const { payload: responsePayload, requestId } = await requestWithAuth(cfg.bookPath, {
    method: 'POST',
    body: payload,
    fetchImpl,
  });

  const shipment = responsePayload?.data || responsePayload;
  return {
    awbNumber: String(shipment?.awb_number || shipment?.awb || '').trim(),
    courierName: String(
      shipment?.courier_name || shipment?.courier || overrides.courierName || 'BookMyDocket'
    ).trim(),
    labelUrl: String(shipment?.label_url || '').trim(),
    trackingUrl: String(shipment?.tracking_url || '').trim(),
    charges: shipment?.charges ?? null,
    shipmentId: String(shipment?.shipment_id || shipment?.id || '').trim(),
    trackingStatus: String(shipment?.status || 'booked').trim(),
    requestId,
    parcel,
  };
}

export async function trackBookMyDocketShipment(target, { fetchImpl = fetch } = {}) {
  const awbNumber =
    typeof target === 'string' ? target.trim() : String(target?.awbNumber || target?.awb_number || '').trim();
  const orderId =
    typeof target === 'object' && target !== null
      ? String(target.orderId || target.order_id || '').trim()
      : '';

  if (!awbNumber && !orderId) {
    const err = new Error('AWB number or order_id is required to track shipment.');
    err.status = 400;
    throw err;
  }

  const cfg = getBookMyDocketConfig();
  const body = awbNumber ? { awb_number: awbNumber } : { order_id: orderId };
  const { payload, requestId } = await requestWithAuth(cfg.trackPath, {
    method: 'POST',
    body,
    fetchImpl,
  });

  const info = payload?.data || payload;
  return {
    awbNumber: String(info?.awb_number || awbNumber).trim(),
    orderId: String(info?.order_id || orderId).trim(),
    courierName: String(info?.courier_name || info?.courier || '').trim(),
    trackingStatus: String(info?.status || info?.current_status || '').trim(),
    trackingUrl: String(info?.tracking_url || '').trim(),
    checkpoints: Array.isArray(info?.checkpoints || info?.scans)
      ? info.checkpoints || info.scans
      : [],
    requestId,
  };
}

export async function cancelBookMyDocketShipment(
  { awbNumber, orderId, reason } = {},
  { fetchImpl = fetch } = {}
) {
  const cleanAwb = String(awbNumber || '').trim();
  const cleanOrderId = String(orderId || '').trim();
  if (!cleanAwb && !cleanOrderId) {
    const err = new Error('AWB number or order_id is required to cancel shipment.');
    err.status = 400;
    throw err;
  }

  const cfg = getBookMyDocketConfig();
  const body = {
    ...(cleanAwb ? { awb_number: cleanAwb } : {}),
    ...(cleanOrderId ? { order_id: cleanOrderId } : {}),
    ...(reason ? { reason: String(reason).trim() } : {}),
  };

  const { payload, requestId } = await requestWithAuth(cfg.cancelPath, {
    method: 'POST',
    body,
    fetchImpl,
  });

  const info = payload?.data || payload;
  return {
    awbNumber: String(info?.awb_number || cleanAwb).trim(),
    orderId: String(info?.order_id || cleanOrderId).trim(),
    status: String(info?.status || 'cancelled').trim(),
    message: String(payload?.message || info?.message || 'Shipment cancelled.').trim(),
    requestId,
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
  if (
    [
      'shipped',
      'in_transit',
      'in transit',
      'out_for_delivery',
      'out for delivery',
      'picked_up',
      'manifested',
      'booked',
    ].includes(normalized)
  ) {
    return 'shipped';
  }
  return null;
}
