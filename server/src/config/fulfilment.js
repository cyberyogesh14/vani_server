import mongoose from 'mongoose';
import StoreSettings from '../models/StoreSettings.js';
import { getCached, invalidateCachePrefix, setCached } from '../utils/cache.js';

export const SELF_PICKUP_PIN_CODE = process.env.SELF_PICKUP_PIN_CODE?.trim() || '136027';

export const FULFILMENT_METHODS = Object.freeze({
  SELF_PICKUP: 'SELF_PICKUP',
  HOME_DELIVERY: 'HOME_DELIVERY',
});

export const PICKUP_STATUSES = Object.freeze([
  'Order Confirmed',
  'Preparing',
  'Ready for Pickup',
  'Picked Up',
]);

export const DELIVERY_ORDER_STATUSES = Object.freeze([
  'pending',
  'confirmed',
  'shipped',
  'delivered',
  'cancelled',
]);

export const PIN_CODE_RE = /^\d{6}$/;

export const SELF_PICKUP_MESSAGE =
  'Great! Self-pickup is available in Kaithal. Home delivery is not available at this location.';

export const PICKUP_NOTIFICATION_MESSAGE =
  'You will be notified when your order is ready for collection.';

const SETTINGS_CACHE_KEY = 'settings:fulfilment';

export function getDefaultStoreSettings() {
  return {
    storeName: process.env.STORE_NAME?.trim() || 'Vani Garments',
    pickupLocation: process.env.STORE_PICKUP_LOCATION?.trim() || `Kaithal, Haryana – ${SELF_PICKUP_PIN_CODE}`,
    pickupAddress: process.env.STORE_PICKUP_ADDRESS?.trim() || '',
    pickupInstructions:
      process.env.STORE_PICKUP_INSTRUCTIONS?.trim() ||
      'Please carry your order number and valid contact details when collecting your order from our store.',
    pickupHours: process.env.STORE_PICKUP_HOURS?.trim() || 'Mon–Sat, 10:00 AM – 6:00 PM IST',
    supportPhone: process.env.STORE_SUPPORT_PHONE?.trim() || '+91 9254112289',
    supportEmail: process.env.STORE_SUPPORT_EMAIL?.trim() || 'hello@vanigarments.in',
  };
}

export function normalizePinCode(value) {
  return String(value ?? '').trim();
}

export function isValidPinCode(value) {
  return PIN_CODE_RE.test(normalizePinCode(value));
}

export function isSelfPickupPinCode(value) {
  return normalizePinCode(value) === SELF_PICKUP_PIN_CODE;
}

export function resolveFulfilmentMethodForPin(pinCode) {
  const cleanPin = normalizePinCode(pinCode);
  if (!PIN_CODE_RE.test(cleanPin)) {
    const err = new Error('Please enter a valid 6-digit PIN code.');
    err.status = 400;
    throw err;
  }
  return cleanPin === SELF_PICKUP_PIN_CODE
    ? FULFILMENT_METHODS.SELF_PICKUP
    : FULFILMENT_METHODS.HOME_DELIVERY;
}

export function validateFulfilmentSelection({ pinCode, fulfilmentMethod } = {}) {
  const cleanPin = normalizePinCode(pinCode);
  if (!PIN_CODE_RE.test(cleanPin)) {
    const err = new Error('Please enter a valid 6-digit PIN code.');
    err.status = 400;
    throw err;
  }

  const expectedMethod = resolveFulfilmentMethodForPin(cleanPin);

  if (fulfilmentMethod !== undefined && fulfilmentMethod !== null && String(fulfilmentMethod).trim() !== '') {
    const normalizedMethod = String(fulfilmentMethod).trim().toUpperCase();
    if (!Object.values(FULFILMENT_METHODS).includes(normalizedMethod)) {
      const err = new Error('Unsupported fulfilment method.');
      err.status = 400;
      throw err;
    }

    if (normalizedMethod !== expectedMethod) {
      const message =
        cleanPin === SELF_PICKUP_PIN_CODE
          ? `Home delivery is not available for PIN code ${SELF_PICKUP_PIN_CODE}. Kaithal orders must use self-pickup.`
          : `Self-pickup is only available for PIN code ${SELF_PICKUP_PIN_CODE} (Kaithal). Please use home delivery.`;
      const err = new Error(message);
      err.status = 400;
      throw err;
    }
  }

  return {
    pinCode: cleanPin,
    fulfilmentMethod: expectedMethod,
  };
}

/**
 * Existing shipping calculation for home delivery orders; self-pickup is always ₹0.
 */
export function calculateShippingForFulfilment(subtotal, { fulfilmentMethod } = {}) {
  if (fulfilmentMethod === FULFILMENT_METHODS.SELF_PICKUP) {
    return 0;
  }

  const cleanSubtotal = Math.max(0, Number(subtotal) || 0);
  if (cleanSubtotal === 0) return 0;

  const flatDeliveryFee = Math.max(0, Number(process.env.DELIVERY_SHIPPING_FEE || 0) || 0);
  const freeThreshold = Math.max(0, Number(process.env.FREE_SHIPPING_THRESHOLD || 0) || 0);
  if (flatDeliveryFee > 0 && (freeThreshold === 0 || cleanSubtotal < freeThreshold)) {
    return flatDeliveryFee;
  }

  return 0;
}

export function formatPickupLocationLabel(settings = {}) {
  const location = settings.pickupLocation || `Kaithal, Haryana – ${SELF_PICKUP_PIN_CODE}`;
  const address = settings.pickupAddress?.trim();
  return address ? `${address}, ${location}` : location;
}

export async function getStorePickupSettings() {
  const cached = getCached(SETTINGS_CACHE_KEY);
  if (cached) return cached;

  const defaults = getDefaultStoreSettings();
  if (mongoose.connection.readyState !== 1) {
    return defaults;
  }

  const doc = await StoreSettings.findOne({ key: 'primary' }).lean();
  const merged = {
    storeName: doc?.storeName?.trim() || defaults.storeName,
    pickupLocation: doc?.pickupLocation?.trim() || defaults.pickupLocation,
    pickupAddress: doc?.pickupAddress !== undefined ? String(doc.pickupAddress).trim() : defaults.pickupAddress,
    pickupInstructions: doc?.pickupInstructions?.trim() || defaults.pickupInstructions,
    pickupHours: doc?.pickupHours?.trim() || defaults.pickupHours,
    supportPhone: doc?.supportPhone?.trim() || defaults.supportPhone,
    supportEmail: doc?.supportEmail?.trim() || defaults.supportEmail,
  };

  setCached(SETTINGS_CACHE_KEY, merged, 30_000);
  return merged;
}

export async function updateStorePickupSettings(updates = {}) {
  const defaults = getDefaultStoreSettings();
  const next = {
    storeName: String(updates.storeName ?? defaults.storeName).trim() || defaults.storeName,
    pickupLocation: String(updates.pickupLocation ?? defaults.pickupLocation).trim() || defaults.pickupLocation,
    pickupAddress: String(updates.pickupAddress ?? '').trim(),
    pickupInstructions:
      String(updates.pickupInstructions ?? defaults.pickupInstructions).trim() || defaults.pickupInstructions,
    pickupHours: String(updates.pickupHours ?? defaults.pickupHours).trim() || defaults.pickupHours,
    supportPhone: String(updates.supportPhone ?? defaults.supportPhone).trim() || defaults.supportPhone,
    supportEmail: String(updates.supportEmail ?? defaults.supportEmail).trim() || defaults.supportEmail,
  };

  await StoreSettings.findOneAndUpdate(
    { key: 'primary' },
    { $set: next, $setOnInsert: { key: 'primary' } },
    { upsert: true, new: true }
  );

  invalidateCachePrefix('settings:');
  setCached(SETTINGS_CACHE_KEY, next, 30_000);
  return next;
}

export async function getPublicFulfilmentConfig() {
  const settings = await getStorePickupSettings();
  return {
    selfPickupPinCode: SELF_PICKUP_PIN_CODE,
    fulfilmentMethods: FULFILMENT_METHODS,
    pickupStatuses: PICKUP_STATUSES,
    selfPickupMessage: SELF_PICKUP_MESSAGE,
    pickupReadyNotificationMessage: PICKUP_NOTIFICATION_MESSAGE,
    storeName: settings.storeName,
    pickupLocation: settings.pickupLocation,
    pickupAddress: settings.pickupAddress,
    pickupInstructions: settings.pickupInstructions,
    pickupHours: settings.pickupHours,
    supportPhone: settings.supportPhone,
    supportEmail: settings.supportEmail,
    deliveryShippingFee: Math.max(0, Number(process.env.DELIVERY_SHIPPING_FEE || 0) || 0),
    freeShippingThreshold: Math.max(0, Number(process.env.FREE_SHIPPING_THRESHOLD || 0) || 0),
  };
}
