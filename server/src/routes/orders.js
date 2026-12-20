import express from 'express';
import multer from 'multer';
import Order, { sanitizeOrderForCustomer } from '../models/Order.js';
import Product from '../models/Product.js';
import VerifiedFirebaseToken from '../models/VerifiedFirebaseToken.js';
import { optionalCustomer, requireAdmin } from '../middleware/auth.js';
import { normalizeIndianMobile } from '../utils/phone.js';
import { verifyCheckoutVerificationToken } from '../utils/firebaseCheckoutToken.js';
import { orderRateLimit } from '../middleware/rateLimit.js';
import { restoreOrderStock } from '../utils/productStock.js';
import {
  sendOrderConfirmationEmail,
  sendOrderStatusEmail,
  sendPaymentRejectedEmail,
  sendPaymentVerifiedEmail,
  sendUpiOrderPendingEmail,
} from '../utils/mailer.js';
import { invalidateCachePrefix } from '../utils/cache.js';
import { deleteCloudinaryAsset, getSignedPaymentScreenshotUrl, uploadPaymentScreenshot } from '../utils/cloudinary.js';
import {
  calculateOrderAmounts,
  deductStockAtomic,
  generateOrderNumber,
  isValidTransactionId,
  normalizeTransactionId,
  prepareOrderSummary,
  rollbackStockDeductions,
  validateOrderDetails,
} from '../utils/orderHelpers.js';
import {
  calculateShippingForFulfilment,
  DELIVERY_ORDER_STATUSES,
  FULFILMENT_METHODS,
  getPublicFulfilmentConfig,
  getStorePickupSettings,
  normalizePinCode,
  PICKUP_STATUSES,
  resolveFulfilmentMethodForPin,
  validateFulfilmentSelection,
} from '../config/fulfilment.js';

const router = express.Router();

const PAYMENT_SCREENSHOT_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
]);

const paymentScreenshotUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!PAYMENT_SCREENSHOT_MIME_TYPES.has(file.mimetype)) {
      return cb(new Error('Payment screenshot must be a JPG, PNG, WebP, or AVIF image.'));
    }
    return cb(null, true);
  },
});

function parseItemsPayload(rawItems) {
  if (Array.isArray(rawItems)) return rawItems;
  if (typeof rawItems === 'string') {
    try {
      const parsed = JSON.parse(rawItems);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function maybePaymentScreenshotUpload(req, res, next) {
  const contentType = req.headers['content-type'] || '';
  if (!contentType.includes('multipart/form-data')) return next();
  return paymentScreenshotUpload.single('paymentScreenshot')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Invalid payment screenshot upload.' });
    return next();
  });
}

async function buildPinCodeEvaluation(rawPinCode, rawSubtotal = 0) {
  const pinCode = normalizePinCode(rawPinCode);
  const fulfilmentMethod = resolveFulfilmentMethodForPin(pinCode);
  const cfg = await getPublicFulfilmentConfig();
  const subtotal = Math.max(0, Number(rawSubtotal) || 0);
  const shippingAmount = calculateShippingForFulfilment(subtotal, { fulfilmentMethod, pinCode });
  const isSelfPickup = fulfilmentMethod === FULFILMENT_METHODS.SELF_PICKUP;

  return {
    valid: true,
    pinCode,
    fulfilmentMethod,
    shippingAmount,
    message: isSelfPickup
      ? cfg.selfPickupMessage
      : `Home delivery is available for PIN code ${pinCode}.`,
    pickupInfo: isSelfPickup
      ? {
          fulfilmentLabel: 'Self Pickup',
          location: cfg.pickupLocation,
          address: cfg.pickupAddress,
          instructions: cfg.pickupInstructions,
          hours: cfg.pickupHours,
          supportPhone: cfg.supportPhone,
          supportEmail: cfg.supportEmail,
          notificationMessage: cfg.pickupReadyNotificationMessage,
        }
      : null,
  };
}

router.get('/fulfilment-config', async (_req, res) => {
  try {
    const config = await getPublicFulfilmentConfig();
    return res.json(config);
  } catch (err) {
    return res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
});

router.get('/check-pincode', async (req, res) => {
  try {
    const result = await buildPinCodeEvaluation(req.query.pinCode, req.query.subtotal);
    return res.json(result);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

router.post('/check-pincode', async (req, res) => {
  try {
    const result = await buildPinCodeEvaluation(req.body?.pinCode, req.body?.subtotal);
    return res.json(result);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

router.post('/', orderRateLimit, optionalCustomer, maybePaymentScreenshotUpload, async (req, res) => {
  let uploadedScreenshotPublicId = '';
  try {
    const body = req.body || {};
    const items = parseItemsPayload(body.items);
    const payload = { ...body, items };
    const {
      paymentMethod,
      promoCode,
      clientRequestId: rawClientRequestId,
    } = payload;

    const clientRequestId =
      typeof rawClientRequestId === 'string' ? rawClientRequestId.trim().slice(0, 80) : '';
    if (clientRequestId) {
      const existingOrder = await Order.findOne({ clientRequestId });
      if (existingOrder) {
        return res.status(200).json(sanitizeOrderForCustomer(existingOrder));
      }
    }

    if (
      paymentMethod !== undefined &&
      paymentMethod !== '' &&
      paymentMethod !== 'UPI' &&
      paymentMethod !== 'COD'
    ) {
      return res.status(400).json({ error: 'Unsupported payment method.' });
    }

    const method = paymentMethod === 'UPI' ? 'UPI' : 'COD';

    const validated = validateOrderDetails(payload);
    const isSelfPickup = validated.fulfilmentMethod === FULFILMENT_METHODS.SELF_PICKUP;
    const normalizedCheckoutMobile = normalizeIndianMobile(validated.phone);

    const checkoutVerificationToken =
      typeof body.checkoutVerificationToken === 'string'
        ? body.checkoutVerificationToken.trim()
        : '';

    const checkoutProof = verifyCheckoutVerificationToken(checkoutVerificationToken, {
      expectedPhone: normalizedCheckoutMobile,
      req,
    });

    const alreadyUsed = await VerifiedFirebaseToken.findOne({ tokenHash: checkoutProof.jtiHash })
      .select('_id')
      .lean();
    if (alreadyUsed) {
      return res.status(409).json({
        error: 'This mobile verification has already been used. Please verify your mobile number again.',
      });
    }

    let normalizedTxnId = '';
    let screenshot = { url: '', publicId: '' };
    if (method === 'UPI') {
      normalizedTxnId = normalizeTransactionId(body.transactionId);
      if (!normalizedTxnId) {
        return res.status(400).json({ error: 'UPI Transaction ID / UTR is required.' });
      }
      if (!isValidTransactionId(normalizedTxnId)) {
        return res.status(400).json({ error: 'Enter a valid UPI Transaction ID / UTR (8-40 letters/numbers).' });
      }

      const duplicate = await Order.findOne({
        paymentMethod: 'UPI',
        transactionId: normalizedTxnId,
      }).select('_id orderNumber').lean();
      if (duplicate) {
        return res.status(409).json({
          error: 'This UPI Transaction ID / UTR has already been used. Please enter the correct transaction ID or contact support.',
        });
      }

      if (req.file?.buffer) {
        screenshot = await uploadPaymentScreenshot(req.file.buffer, req.file.originalname || 'payment-proof');
        uploadedScreenshotPublicId = screenshot.publicId || '';
      }
    }

    const pickupSettings = isSelfPickup ? await getStorePickupSettings() : null;
    const summary = await prepareOrderSummary(Product, items, promoCode, {
      fulfilmentMethod: validated.fulfilmentMethod,
      pinCode: validated.pinCode,
    });
    const appliedDeductions = await deductStockAtomic(Product, summary.normalizedItems, summary.requestedStock);
    try {
      await VerifiedFirebaseToken.create({
        tokenHash: checkoutProof.jtiHash,
        firebaseUid: checkoutProof.firebaseUid,
        phone: checkoutProof.phone,
        purpose: 'checkout_proof',
        expiresAt: checkoutProof.expiresAt,
      });
    } catch (consumeErr) {
      await rollbackStockDeductions(Product, appliedDeductions);
      if (consumeErr?.code === 11000) {
        return res.status(409).json({
          error: 'This mobile verification has already been used. Please verify your mobile number again.',
        });
      }
      throw consumeErr;
    }

    const orderNumber = generateOrderNumber();

    let order;
    try {
      order = await Order.create({
        orderNumber,
        customerId: req.customer?.sub || null,
        customerName: validated.customerName,
        email: validated.email,
        phone: normalizedCheckoutMobile,
        pinCode: validated.pinCode,
        fulfilmentMethod: validated.fulfilmentMethod,
        address: validated.address,
        city: validated.city,
        pickupLocation: isSelfPickup ? pickupSettings.pickupLocation : '',
        pickupAddress: isSelfPickup ? pickupSettings.pickupAddress : '',
        pickupInstructions: isSelfPickup ? pickupSettings.pickupInstructions : '',
        pickupStatus: isSelfPickup && method === 'COD' ? 'Order Confirmed' : '',
        clientRequestId,
        paymentMethod: method,
        paymentStatus: 'pending',
        transactionId: normalizedTxnId,
        paymentScreenshot: screenshot.url,
        paymentScreenshotPublicId: screenshot.publicId,
        promoCode: summary.cleanCode,
        subtotal: summary.subtotal,
        discountAmount: summary.discountAmount,
        shippingAmount: isSelfPickup ? 0 : summary.shippingAmount,
        total: summary.total,
        items: summary.normalizedItems,
        status: 'pending',
      });
    } catch (createErr) {
      await VerifiedFirebaseToken.deleteOne({ tokenHash: checkoutProof.jtiHash }).catch(() => {});
      await rollbackStockDeductions(Product, appliedDeductions);
      if (createErr?.code === 11000 && clientRequestId && createErr?.keyPattern?.clientRequestId) {
        if (uploadedScreenshotPublicId) {
          deleteCloudinaryAsset(uploadedScreenshotPublicId, { type: 'authenticated', resourceType: 'image' }).catch(() => {});
          uploadedScreenshotPublicId = '';
        }
        const existingOrder = await Order.findOne({ clientRequestId });
        if (existingOrder) {
          return res.status(200).json(sanitizeOrderForCustomer(existingOrder));
        }
      }
      if (createErr?.code === 11000 && method === 'UPI') {
        const err = new Error('This UPI Transaction ID / UTR has already been used.');
        err.status = 409;
        throw err;
      }
      throw createErr;
    }

    if (appliedDeductions.length > 0) {
      invalidateCachePrefix('products:');
    }

    if (method === 'UPI') {
      sendUpiOrderPendingEmail(order).catch((mailErr) => {
        console.warn('UPI pending email skipped:', mailErr.message);
      });
    } else {
      sendOrderConfirmationEmail(order).catch((mailErr) => {
        console.warn('Order confirmation email skipped:', mailErr.message);
      });
    }

    return res.status(201).json(sanitizeOrderForCustomer(order));
  } catch (err) {
    if (uploadedScreenshotPublicId) {
      deleteCloudinaryAsset(uploadedScreenshotPublicId, { type: 'authenticated', resourceType: 'image' }).catch(() => {});
    }
    return res.status(err.status || 400).json({ error: err.message });
  }
});

router.get('/', requireAdmin, async (req, res) => {
  try {
    const andConditions = [];
    if (req.query.status !== undefined) {
      if (typeof req.query.status !== 'string') {
        return res.status(400).json({ error: 'Invalid status filter.' });
      }
      const statusParam = req.query.status.trim();
      if (statusParam && statusParam !== 'all') {
        if (!DELIVERY_ORDER_STATUSES.includes(statusParam)) {
          return res.status(400).json({ error: 'Invalid status filter.' });
        }
        andConditions.push({ status: statusParam });
      }
    }
    if (req.query.paymentMethod !== undefined) {
      if (typeof req.query.paymentMethod !== 'string') {
        return res.status(400).json({ error: 'Invalid payment method filter.' });
      }
      const paymentMethodParam = req.query.paymentMethod.trim();
      if (paymentMethodParam && paymentMethodParam !== 'all') {
        if (!['UPI', 'COD'].includes(paymentMethodParam)) {
          return res.status(400).json({ error: 'Invalid payment method filter.' });
        }
        andConditions.push({ paymentMethod: paymentMethodParam });
      }
    }
    if (req.query.paymentStatus !== undefined) {
      if (typeof req.query.paymentStatus !== 'string') {
        return res.status(400).json({ error: 'Invalid payment status filter.' });
      }
      const paymentStatusParam = req.query.paymentStatus.trim();
      if (paymentStatusParam && paymentStatusParam !== 'all') {
        if (!['pending', 'paid', 'failed', 'refunded', 'verified', 'rejected'].includes(paymentStatusParam)) {
          return res.status(400).json({ error: 'Invalid payment status filter.' });
        }
        andConditions.push({ paymentStatus: paymentStatusParam });
      }
    }
    if (req.query.fulfilmentMethod !== undefined) {
      if (typeof req.query.fulfilmentMethod !== 'string') {
        return res.status(400).json({ error: 'Invalid fulfilment filter.' });
      }
      const fulfilmentParam = req.query.fulfilmentMethod.trim();
      if (fulfilmentParam && fulfilmentParam !== 'all') {
        if (fulfilmentParam === FULFILMENT_METHODS.SELF_PICKUP) {
          andConditions.push({ fulfilmentMethod: FULFILMENT_METHODS.SELF_PICKUP });
        } else if (fulfilmentParam === FULFILMENT_METHODS.HOME_DELIVERY) {
          andConditions.push({
            $or: [
              { fulfilmentMethod: FULFILMENT_METHODS.HOME_DELIVERY },
              { fulfilmentMethod: { $exists: false } },
            ],
          });
        } else {
          return res.status(400).json({ error: 'Invalid fulfilment filter.' });
        }
      }
    }
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      andConditions.push({
        $or: [
          { orderNumber: rx },
          { phone: rx },
          { customerName: rx },
          { email: rx },
          { transactionId: rx },
          { pinCode: rx },
        ],
      });
    }

    const filter = andConditions.length > 0 ? { $and: andConditions } : {};
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const hasPage = req.query.page !== undefined;
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const skip = hasPage ? (page - 1) * limit : 0;

    const queryChain = Order.find(filter).sort({ createdAt: -1 });
    if (typeof queryChain.skip === 'function') {
      queryChain.skip(skip);
    }
    const orders = await queryChain.limit(limit).lean();
    const total =
      hasPage && typeof Order.countDocuments === 'function'
        ? await Order.countDocuments(filter)
        : orders.length;

    const withScreenshots = orders.map((o) => ({
      ...o,
      fulfilmentMethod: o.fulfilmentMethod || FULFILMENT_METHODS.HOME_DELIVERY,
      paymentScreenshotUrl: o.paymentScreenshotPublicId
        ? getSignedPaymentScreenshotUrl(o.paymentScreenshotPublicId)
        : o.paymentScreenshot || '',
    }));

    const totalPages = Math.max(1, Math.ceil(total / limit));
    res.setHeader('X-Total-Count', String(total));
    res.setHeader('X-Page', String(page));
    res.setHeader('X-Limit', String(limit));
    res.setHeader('X-Total-Pages', String(totalPages));

    if (hasPage) {
      return res.json({ items: withScreenshots, page, limit, total, totalPages });
    }
    return res.json(withScreenshots);
  } catch (err) {
    return res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
});

router.patch('/:id', requireAdmin, async (req, res) => {
  try {
    const existing = await Order.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Order not found' });

    if (req.body.paymentStatus !== undefined || req.body.transactionId !== undefined) {
      return res.status(400).json({ error: 'Payment fields cannot be modified through this endpoint.' });
    }

    const previousStatus = existing.status;
    const previousPickupStatus = existing.pickupStatus || '';
    const hasStatusUpdate = req.body.status !== undefined;
    const hasPickupStatusUpdate = req.body.pickupStatus !== undefined;
    const hasFulfilmentEdit =
      req.body.pinCode !== undefined ||
      req.body.fulfilmentMethod !== undefined ||
      req.body.address !== undefined ||
      req.body.city !== undefined;

    if (!hasStatusUpdate && !hasPickupStatusUpdate && !hasFulfilmentEdit) {
      return res.status(400).json({ error: 'Order status or update fields are required.' });
    }

    let effectiveMethod = existing.fulfilmentMethod || FULFILMENT_METHODS.HOME_DELIVERY;

    if (hasFulfilmentEdit) {
      const nextPin = req.body.pinCode !== undefined ? req.body.pinCode : existing.pinCode;
      const requestedMethod =
        req.body.fulfilmentMethod !== undefined
          ? req.body.fulfilmentMethod
          : req.body.pinCode !== undefined
            ? undefined
            : effectiveMethod;

      if (nextPin || req.body.fulfilmentMethod !== undefined) {
        const validated = validateFulfilmentSelection({
          pinCode: nextPin,
          fulfilmentMethod: requestedMethod,
        });
        existing.pinCode = validated.pinCode;
        existing.fulfilmentMethod = validated.fulfilmentMethod;
        effectiveMethod = validated.fulfilmentMethod;

        const amounts = calculateOrderAmounts(existing.subtotal, {
          fulfilmentMethod: effectiveMethod,
          pinCode: existing.pinCode,
        });
        existing.shippingAmount = effectiveMethod === FULFILMENT_METHODS.SELF_PICKUP ? 0 : amounts.shippingAmount;
        existing.total = Math.max(0, existing.subtotal - (existing.discountAmount || 0) + existing.shippingAmount);

        if (effectiveMethod === FULFILMENT_METHODS.SELF_PICKUP) {
          const settings = await getStorePickupSettings();
          existing.pickupLocation = settings.pickupLocation;
          existing.pickupAddress = settings.pickupAddress;
          existing.pickupInstructions = settings.pickupInstructions;
          existing.address = '';
          existing.city = String(req.body.city || existing.city || 'Kaithal').trim() || 'Kaithal';
          if (!existing.pickupStatus && existing.status !== 'cancelled') {
            existing.pickupStatus =
              existing.paymentMethod === 'UPI' && existing.paymentStatus !== 'verified'
                ? ''
                : 'Order Confirmed';
          }
        } else {
          existing.pickupLocation = '';
          existing.pickupAddress = '';
          existing.pickupInstructions = '';
          existing.pickupStatus = '';
        }
      }

      if (effectiveMethod === FULFILMENT_METHODS.HOME_DELIVERY) {
        const nextAddress = req.body.address !== undefined ? String(req.body.address).trim() : existing.address;
        const nextCity = req.body.city !== undefined ? String(req.body.city).trim() : existing.city;
        if (!nextAddress || !nextCity) {
          return res.status(400).json({ error: 'Delivery address and city are required for home delivery orders.' });
        }
        existing.address = nextAddress;
        existing.city = nextCity;
      }
    }

    if (hasPickupStatusUpdate) {
      if (effectiveMethod !== FULFILMENT_METHODS.SELF_PICKUP) {
        return res.status(400).json({ error: 'Pickup status can only be updated for self-pickup orders.' });
      }
      const nextPickupStatus = String(req.body.pickupStatus || '').trim();
      if (!PICKUP_STATUSES.includes(nextPickupStatus)) {
        return res.status(400).json({
          error: `Invalid pickup status. Allowed values: ${PICKUP_STATUSES.join(', ')}.`,
        });
      }
      if (existing.paymentMethod === 'UPI' && existing.paymentStatus !== 'verified') {
        return res.status(400).json({
          error: 'UPI payment must be manually verified before confirming or processing this order.',
        });
      }
      if (existing.status === 'cancelled' && !hasStatusUpdate) {
        return res.status(400).json({ error: 'Cancelled orders cannot be updated.' });
      }
      existing.pickupStatus = nextPickupStatus;
      if (!hasStatusUpdate) {
        existing.status = nextPickupStatus === 'Picked Up' ? 'delivered' : 'confirmed';
      }
    }

    if (hasStatusUpdate) {
      const nextStatus = req.body.status;
      if (!DELIVERY_ORDER_STATUSES.includes(nextStatus)) {
        return res.status(400).json({ error: 'Invalid order status.' });
      }
      if (effectiveMethod === FULFILMENT_METHODS.SELF_PICKUP && nextStatus === 'shipped') {
        return res.status(400).json({
          error: 'Self-pickup orders cannot be marked as shipped. Use pickup status instead.',
        });
      }
      if (
        existing.paymentMethod === 'UPI' &&
        existing.paymentStatus !== 'verified' &&
        ['confirmed', 'shipped', 'delivered'].includes(nextStatus)
      ) {
        return res.status(400).json({
          error: 'UPI payment must be manually verified before confirming or processing this order.',
        });
      }
      existing.status = nextStatus;

      if (effectiveMethod === FULFILMENT_METHODS.SELF_PICKUP && !hasPickupStatusUpdate) {
        if (nextStatus === 'confirmed' && !existing.pickupStatus) {
          existing.pickupStatus = 'Order Confirmed';
        } else if (nextStatus === 'delivered') {
          existing.pickupStatus = 'Picked Up';
        }
      }
    }

    const updated = await existing.save();

    if (previousStatus !== 'cancelled' && updated.status === 'cancelled') {
      await restoreOrderStock(Product, updated.items);
      invalidateCachePrefix('products:');
    }

    const statusChanged =
      previousStatus !== updated.status &&
      ['confirmed', 'shipped', 'delivered', 'cancelled'].includes(updated.status);
    const pickupStatusChanged =
      effectiveMethod === FULFILMENT_METHODS.SELF_PICKUP &&
      previousPickupStatus !== (updated.pickupStatus || '') &&
      Boolean(updated.pickupStatus);

    if (statusChanged || pickupStatusChanged) {
      sendOrderStatusEmail(updated).catch((mailErr) => {
        console.warn('Order status email skipped:', mailErr.message);
      });
    }

    return res.json(updated);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

router.patch('/:id/payment/verify', requireAdmin, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.paymentMethod !== 'UPI') {
      return res.status(400).json({ error: 'Only manual UPI payments can be verified here.' });
    }
    if (order.paymentStatus === 'verified') {
      return res.status(409).json({ error: 'Payment is already verified.', order });
    }
    if (order.paymentStatus === 'rejected') {
      return res.status(409).json({ error: 'A rejected payment cannot be verified. Ask customer to place a new order.' });
    }
    if (order.status === 'cancelled') {
      return res.status(400).json({ error: 'Cancelled orders cannot be marked as paid.' });
    }

    order.paymentStatus = 'verified';
    order.paymentVerifiedAt = new Date();
    order.paymentVerifiedBy = req.admin?.email || 'admin';
    order.paymentRejectionReason = '';
    if (order.status === 'pending') {
      order.status = 'confirmed';
    }
    if (order.fulfilmentMethod === FULFILMENT_METHODS.SELF_PICKUP && !order.pickupStatus) {
      order.pickupStatus = 'Order Confirmed';
    }
    order.paymentVerificationHistory.push({
      action: 'verified',
      byEmail: req.admin?.email || '',
      at: new Date(),
    });
    await order.save();

    sendPaymentVerifiedEmail(order).catch((mailErr) => {
      console.warn('Payment verified email skipped:', mailErr.message);
    });

    return res.json(order);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.patch('/:id/payment/reject', requireAdmin, async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 5) {
      return res.status(400).json({ error: 'A rejection reason (min 5 characters) is required.' });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.paymentMethod !== 'UPI') {
      return res.status(400).json({ error: 'Only manual UPI payments can be rejected here.' });
    }
    if (order.paymentStatus === 'verified') {
      return res.status(409).json({ error: 'A verified payment cannot be rejected.' });
    }
    if (order.paymentStatus === 'rejected') {
      return res.status(409).json({ error: 'Payment is already rejected.', order });
    }

    const wasCancelled = order.status === 'cancelled';
    order.paymentStatus = 'rejected';
    order.paymentVerifiedAt = null;
    order.paymentVerifiedBy = req.admin?.email || 'admin';
    order.paymentRejectionReason = reason;
    order.status = 'cancelled'; // do not process; release reserved stock
    order.paymentVerificationHistory.push({
      action: 'rejected',
      byEmail: req.admin?.email || '',
      reason,
      at: new Date(),
    });
    await order.save();

    if (!wasCancelled) {
      await restoreOrderStock(Product, order.items);
      invalidateCachePrefix('products:');
    }

    sendPaymentRejectedEmail(order).catch((mailErr) => {
      console.warn('Payment rejected email skipped:', mailErr.message);
    });

    return res.json(order);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/:id', requireAdmin, async (req, res) => {
  try {
    const deleted = await Order.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Order not found' });

    if (deleted.status !== 'cancelled' && Array.isArray(deleted.items) && deleted.items.length > 0) {
      await restoreOrderStock(Product, deleted.items);
      invalidateCachePrefix('products:');
    }

    if (deleted.paymentScreenshotPublicId) {
      deleteCloudinaryAsset(deleted.paymentScreenshotPublicId, {
        type: 'authenticated',
        resourceType: 'image',
      }).catch(() => {});
    }

    return res.json({ ok: true });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

export default router;
