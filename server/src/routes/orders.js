import express from 'express';
import multer from 'multer';
import Order, { sanitizeOrderForCustomer } from '../models/Order.js';
import Product from '../models/Product.js';
import { optionalCustomer, requireAdmin } from '../middleware/auth.js';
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
  deductStockAtomic,
  generateOrderNumber,
  isValidTransactionId,
  normalizeTransactionId,
  prepareOrderSummary,
  rollbackStockDeductions,
  validateDeliveryDetails,
} from '../utils/orderHelpers.js';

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

router.post('/', orderRateLimit, optionalCustomer, maybePaymentScreenshotUpload, async (req, res) => {
  let uploadedScreenshotPublicId = '';
  try {
    const body = req.body || {};
    const items = parseItemsPayload(body.items);
    const payload = { ...body, items };
    const {
      customerName,
      email,
      phone,
      address,
      city,
      paymentMethod,
      promoCode,
    } = payload;

    if (paymentMethod && paymentMethod !== 'UPI' && paymentMethod !== 'COD') {
      return res.status(400).json({ error: 'Unsupported payment method.' });
    }

    const method = paymentMethod === 'UPI' ? 'UPI' : 'COD';

    validateDeliveryDetails(payload);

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

    const summary = await prepareOrderSummary(Product, items, promoCode);
    const appliedDeductions = await deductStockAtomic(Product, summary.normalizedItems, summary.requestedStock);
    const orderNumber = generateOrderNumber();

    let order;
    try {
      order = await Order.create({
        orderNumber,
        customerId: req.customer?.sub || null,
        customerName: customerName.trim(),
        email: email.trim().toLowerCase(),
        phone: phone.trim(),
        address: address.trim(),
        city: city.trim(),
        paymentMethod: method,
        paymentStatus: 'pending',
        transactionId: normalizedTxnId,
        paymentScreenshot: screenshot.url,
        paymentScreenshotPublicId: screenshot.publicId,
        promoCode: summary.cleanCode,
        subtotal: summary.subtotal,
        discountAmount: summary.discountAmount,
        shippingAmount: summary.shippingAmount,
        total: summary.total,
        items: summary.normalizedItems,
        status: 'pending',
      });
    } catch (createErr) {
      await rollbackStockDeductions(Product, appliedDeductions);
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
    const filter = {};
    if (req.query.status && req.query.status !== 'all') {
      filter.status = req.query.status;
    }
    if (req.query.paymentMethod && req.query.paymentMethod !== 'all') {
      filter.paymentMethod = req.query.paymentMethod;
    }
    if (req.query.paymentStatus && req.query.paymentStatus !== 'all') {
      filter.paymentStatus = req.query.paymentStatus;
    }
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { orderNumber: rx },
        { phone: rx },
        { customerName: rx },
        { email: rx },
        { transactionId: rx },
      ];
    }
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 200)));
    const orders = await Order.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    const withScreenshots = orders.map((o) => ({
      ...o,
      paymentScreenshotUrl: o.paymentScreenshotPublicId
        ? getSignedPaymentScreenshotUrl(o.paymentScreenshotPublicId)
        : o.paymentScreenshot || '',
    }));
    return res.json(withScreenshots);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.patch('/:id', requireAdmin, async (req, res) => {
  try {
    const existing = await Order.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Order not found' });

    const previousStatus = existing.status;
    const nextStatus = req.body.status;
    if (!nextStatus) {
      return res.status(400).json({ error: 'Order status is required.' });
    }

    if (req.body.paymentStatus !== undefined || req.body.transactionId !== undefined) {
      return res.status(400).json({ error: 'Payment fields cannot be modified through this endpoint.' });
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
    const updated = await existing.save();

    if (previousStatus !== 'cancelled' && nextStatus === 'cancelled') {
      await restoreOrderStock(Product, updated.items);
      invalidateCachePrefix('products:');
    }

    if (
      previousStatus !== nextStatus &&
      ['confirmed', 'shipped', 'delivered', 'cancelled'].includes(nextStatus)
    ) {
      sendOrderStatusEmail(updated).catch((mailErr) => {
        console.warn('Order status email skipped:', mailErr.message);
      });
    }

    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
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
    return res.json({ ok: true });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

export default router;
