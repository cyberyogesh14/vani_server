import crypto from 'node:crypto';
import { getAvailableStockForSize, PRODUCT_SIZES } from './productStock.js';
import {
  calculateShippingForFulfilment,
  FULFILMENT_METHODS,
  validateFulfilmentSelection,
} from '../config/fulfilment.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function generateOrderNumber() {
  return `BB-${Date.now().toString(36).toUpperCase().slice(-5)}-${crypto
    .randomBytes(2)
    .toString('hex')
    .toUpperCase()}`;
}

export function calculateOrderAmounts(subtotal, options = {}) {
  const cleanSubtotal = Math.max(0, Number(subtotal) || 0);
  const fulfilmentMethod = options?.fulfilmentMethod || FULFILMENT_METHODS.HOME_DELIVERY;
  const shippingAmount = calculateShippingForFulfilment(cleanSubtotal, {
    fulfilmentMethod,
    pinCode: options?.pinCode,
  });
  const total = Math.max(0, cleanSubtotal + shippingAmount);

  return {
    cleanCode: '',
    discountAmount: 0,
    shippingAmount,
    total,
  };
}

export function normalizeTransactionId(value) {
  return String(value || '').trim().toUpperCase();
}

export function isValidTransactionId(value) {
  const id = normalizeTransactionId(value);
  // UPI UTRs are commonly 12 digits; some providers issue alphanumeric refs.
  return /^[A-Z0-9-]{8,40}$/.test(id);
}

export function validateOrderDetails(body = {}) {
  const { customerName, email, phone, address, city, items, pinCode, fulfilmentMethod } = body;

  const cleanName = typeof customerName === 'string' ? customerName.trim() : '';
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  const cleanPhone = typeof phone === 'string' ? phone.trim() : '';

  if (!cleanName || !cleanEmail || !cleanPhone) {
    const err = new Error('Please complete all customer contact fields (name, email, and phone).');
    err.status = 400;
    throw err;
  }

  if (!EMAIL_RE.test(cleanEmail)) {
    const err = new Error('Please enter a valid email address.');
    err.status = 400;
    throw err;
  }

  const digitsPhone = cleanPhone.replace(/\D/g, '');
  if (digitsPhone.length < 10 || digitsPhone.length > 15) {
    const err = new Error('Please enter a valid contact phone number.');
    err.status = 400;
    throw err;
  }

  const resolved = validateFulfilmentSelection({ pinCode, fulfilmentMethod });

  const cleanAddress = typeof address === 'string' ? address.trim() : '';
  const cleanCity = typeof city === 'string' ? city.trim() : '';

  if (resolved.fulfilmentMethod === FULFILMENT_METHODS.HOME_DELIVERY) {
    if (!cleanAddress || !cleanCity) {
      const err = new Error('Please complete all delivery fields.');
      err.status = 400;
      throw err;
    }
  }

  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('Your shopping bag is empty.');
    err.status = 400;
    throw err;
  }

  return {
    customerName: cleanName,
    email: cleanEmail.toLowerCase(),
    phone: cleanPhone,
    pinCode: resolved.pinCode,
    fulfilmentMethod: resolved.fulfilmentMethod,
    address: resolved.fulfilmentMethod === FULFILMENT_METHODS.HOME_DELIVERY ? cleanAddress : '',
    city:
      resolved.fulfilmentMethod === FULFILMENT_METHODS.HOME_DELIVERY
        ? cleanCity
        : cleanCity || 'Kaithal',
  };
}

export const validateDeliveryDetails = validateOrderDetails;

export async function prepareOrderSummary(Product, items, _promoCode = '', options = {}) {
  const productIds = [...new Set(items.map((i) => Number(i.productId)).filter((id) => Number.isInteger(id) && id > 0))];
  const dbProducts = await Product.find({ id: { $in: productIds }, active: true });
  const productMap = new Map(dbProducts.map((p) => [p.id, p]));

  let subtotal = 0;
  let totalWeightGrams = 0;
  const normalizedItems = [];
  const requestedStock = new Map();

  for (const item of items) {
    const productId = Number(item.productId);
    const prod = productMap.get(productId);
    if (!prod || prod.active === false) {
      const err = new Error(`"${item.name || `Item #${productId}`}" is no longer available.`);
      err.status = 400;
      throw err;
    }

    const parsedQty = Number(item.qty);
    if (!Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 50) {
      const err = new Error(`Invalid quantity for "${prod.name}".`);
      err.status = 400;
      throw err;
    }
    const qty = parsedQty;
    const size = String(item.size || 'M').toUpperCase();
    const unitPrice = Number(prod.price);
    subtotal += unitPrice * qty;
    totalWeightGrams += Math.max(50, Math.round(Number(prod.weightGrams) || 500)) * qty;

    normalizedItems.push({
      productId: prod.id,
      name: prod.name,
      category: prod.category || '',
      size,
      price: unitPrice,
      qty,
      weightGrams: Math.max(50, Math.round(Number(prod.weightGrams) || 500)),
    });

    const key = `${prod.id}:${size}`;
    const prev = requestedStock.get(key) || { prod, size, qty: 0 };
    prev.qty += qty;
    requestedStock.set(key, prev);
  }

  for (const { prod, size, qty } of requestedStock.values()) {
    const available = getAvailableStockForSize(prod, size);
    if (available <= 0) {
      const err = new Error(`"${prod.name}" (Size ${size}) is currently out of stock.`);
      err.status = 400;
      throw err;
    }
    if (available < qty) {
      const err = new Error(`Only ${available} left for "${prod.name}" in size ${size}.`);
      err.status = 400;
      throw err;
    }
  }

  const amounts = calculateOrderAmounts(subtotal, options);

  return {
    subtotal,
    totalWeightGrams,
    ...amounts,
    normalizedItems,
    requestedStock,
  };
}

export async function rollbackStockDeductions(Product, appliedDeductions) {
  for (const prev of appliedDeductions) {
    const rollbackUpdate = prev.isSized
      ? { $inc: { [`sizeStock.${prev.size}`]: prev.qty, stock: prev.qty } }
      : { $inc: { stock: prev.qty } };
    await Product.updateOne({ id: prev.productId }, rollbackUpdate);
  }
}

export async function deductStockAtomic(Product, items, preloadedStockMap = null) {
  let stockEntries;

  if (preloadedStockMap) {
    stockEntries = [...preloadedStockMap.values()];
  } else {
    const productIds = [...new Set(items.map((i) => Number(i.productId)).filter(Boolean))];
    const dbProducts = await Product.find({ id: { $in: productIds }, active: true });
    const productMap = new Map(dbProducts.map((p) => [p.id, p]));
    const grouped = new Map();

    for (const item of items) {
      const prod = productMap.get(Number(item.productId));
      if (!prod) continue;
      const size = String(item.size || 'M').toUpperCase();
      const parsedQty = Number(item.qty);
      if (!Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 50) {
        const err = new Error(`Invalid quantity for "${prod.name}".`);
        err.status = 400;
        throw err;
      }
      const qty = parsedQty;
      const key = `${prod.id}:${size}`;
      const prev = grouped.get(key) || { prod, size, qty: 0 };
      prev.qty += qty;
      grouped.set(key, prev);
    }
    stockEntries = [...grouped.values()];
  }

  const appliedDeductions = [];
  for (const { prod, size, qty } of stockEntries) {
    const isSized = prod.hasSizeStock && PRODUCT_SIZES.includes(size);
    const filter = isSized
      ? { id: prod.id, [`sizeStock.${size}`]: { $gte: qty }, stock: { $gte: qty } }
      : { id: prod.id, stock: { $gte: qty } };
    const update = isSized
      ? { $inc: { [`sizeStock.${size}`]: -qty, stock: -qty } }
      : { $inc: { stock: -qty } };

    const decremented = await Product.findOneAndUpdate(filter, update, { new: true });
    if (!decremented) {
      await rollbackStockDeductions(Product, appliedDeductions);
      const err = new Error(`"${prod.name}" (Size ${size}) just went out of stock. Please review your bag.`);
      err.status = 409;
      throw err;
    }
    appliedDeductions.push({ productId: prod.id, size, qty, isSized });
  }

  return appliedDeductions;
}
