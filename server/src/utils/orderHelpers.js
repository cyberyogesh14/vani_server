import crypto from 'node:crypto';
import { getAvailableStockForSize, PRODUCT_SIZES } from './productStock.js';

export function generateOrderNumber() {
  return `BB-${Date.now().toString(36).toUpperCase().slice(-5)}-${crypto
    .randomBytes(2)
    .toString('hex')
    .toUpperCase()}`;
}

export function calculateOrderAmounts(subtotal) {
  const total = Math.max(0, Number(subtotal) || 0);

  return {
    cleanCode: '',
    discountAmount: 0,
    shippingAmount: 0,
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

export function validateDeliveryDetails(body = {}) {
  const { customerName, email, phone, address, city, items } = body;
  if (!customerName?.trim() || !email?.trim() || !phone?.trim() || !address?.trim() || !city?.trim()) {
    const err = new Error('Please complete all delivery fields.');
    err.status = 400;
    throw err;
  }
  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('Your shopping bag is empty.');
    err.status = 400;
    throw err;
  }
}

export async function prepareOrderSummary(Product, items) {
  const productIds = [...new Set(items.map((i) => Number(i.productId)).filter(Boolean))];
  const dbProducts = await Product.find({ id: { $in: productIds } });
  const productMap = new Map(dbProducts.map((p) => [p.id, p]));

  let subtotal = 0;
  const normalizedItems = [];
  const requestedStock = new Map();

  for (const item of items) {
    const productId = Number(item.productId);
    const prod = productMap.get(productId);
    if (!prod) {
      const err = new Error(`"${item.name || `Item #${productId}`}" is no longer available.`);
      err.status = 400;
      throw err;
    }

    const qty = Math.max(1, Math.floor(Number(item.qty || 1)));
    const size = String(item.size || 'M').toUpperCase();
    const unitPrice = Number(prod.price);
    subtotal += unitPrice * qty;

    normalizedItems.push({
      productId: prod.id,
      name: prod.name,
      category: prod.category || '',
      size,
      price: unitPrice,
      qty,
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

  const amounts = calculateOrderAmounts(subtotal);

  return {
    subtotal,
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
    const dbProducts = await Product.find({ id: { $in: productIds } });
    const productMap = new Map(dbProducts.map((p) => [p.id, p]));
    const grouped = new Map();

    for (const item of items) {
      const prod = productMap.get(Number(item.productId));
      if (!prod) continue;
      const size = String(item.size || 'M').toUpperCase();
      const qty = Math.max(1, Math.floor(Number(item.qty || 1)));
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
