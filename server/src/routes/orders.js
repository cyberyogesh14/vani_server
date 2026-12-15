import express from 'express';
import Order, { sanitizeOrderForCustomer } from '../models/Order.js';
import PaymentSession from '../models/PaymentSession.js';
import Product from '../models/Product.js';
import { optionalCustomer, requireAdmin } from '../middleware/auth.js';
import { orderRateLimit } from '../middleware/rateLimit.js';
import { restoreOrderStock } from '../utils/productStock.js';
import { sendOrderConfirmationEmail, sendOrderStatusEmail } from '../utils/mailer.js';
import { notifyAdminOfNewOrder } from '../services/whatsappService.js';
import { invalidateCachePrefix } from '../utils/cache.js';
import {
  createRazorpayOrder,
  getRazorpayConfig,
  verifyRazorpaySignature,
  verifyRazorpayWebhookSignature,
} from '../utils/razorpay.js';
import {
  deductStockAtomic,
  generateOrderNumber,
  prepareOrderSummary,
  rollbackStockDeductions,
  validateDeliveryDetails,
} from '../utils/orderHelpers.js';

const router = express.Router();

async function finalizeRazorpayOrder({ razorpayOrderId, razorpayPaymentId, razorpaySignature = '' }) {
  const existingOrder = await Order.findOne({ razorpayOrderId });
  if (existingOrder) {
    return { order: existingOrder, alreadyFinalized: true };
  }

  const session = await PaymentSession.findOneAndUpdate(
    { razorpayOrderId, status: { $in: ['created', 'failed'] } },
    { $set: { status: 'processing', razorpayPaymentId } },
    { new: true }
  );

  if (!session) {
    const currentSession = await PaymentSession.findOne({ razorpayOrderId });
    if (!currentSession) {
      const err = new Error('Payment session not found or expired.');
      err.status = 404;
      throw err;
    }
    if (currentSession.status === 'paid' && currentSession.orderId) {
      const paidOrder = await Order.findById(currentSession.orderId);
      if (paidOrder) return { order: paidOrder, alreadyFinalized: true };
    }
    if (currentSession.status === 'processing') {
      await new Promise((resolve) => setTimeout(resolve, 350));
      const raceOrder = await Order.findOne({ razorpayOrderId });
      if (raceOrder) return { order: raceOrder, alreadyFinalized: true };
      const err = new Error('Your payment is currently being confirmed. Please check your orders in a moment.');
      err.status = 409;
      throw err;
    }
    const err = new Error('Unable to finalize payment session.');
    err.status = 400;
    throw err;
  }

  let appliedDeductions = [];
  try {
    appliedDeductions = await deductStockAtomic(Product, session.items);
  } catch (stockErr) {
    await PaymentSession.updateOne({ _id: session._id }, { $set: { status: 'failed' } });
    const err = new Error(
      `${stockErr.message} If your payment was debited, please contact support with reference ${razorpayPaymentId}.`
    );
    err.status = stockErr.status || 409;
    throw err;
  }

  let order;
  try {
    order = await Order.create({
      orderNumber: session.orderNumber,
      customerId: session.customerId || null,
      customerName: session.customerName,
      email: session.email,
      phone: session.phone,
      address: session.address,
      city: session.city,
      paymentMethod: 'Razorpay',
      paymentStatus: 'paid',
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      paidAt: new Date(),
      promoCode: session.promoCode,
      subtotal: session.subtotal,
      discountAmount: session.discountAmount,
      shippingAmount: session.shippingAmount,
      total: session.total,
      items: session.items,
      status: 'confirmed',
    });
  } catch (createErr) {
    await rollbackStockDeductions(Product, appliedDeductions);
    if (createErr?.code === 11000) {
      const duplicateOrder = await Order.findOne({ razorpayOrderId });
      if (duplicateOrder) {
        await PaymentSession.updateOne(
          { _id: session._id },
          { $set: { status: 'paid', orderId: duplicateOrder._id } }
        );
        return { order: duplicateOrder, alreadyFinalized: true };
      }
    }
    await PaymentSession.updateOne({ _id: session._id }, { $set: { status: 'failed' } });
    throw createErr;
  }

  await PaymentSession.updateOne(
    { _id: session._id },
    { $set: { status: 'paid', razorpayPaymentId, orderId: order._id } }
  );

  if (appliedDeductions.length > 0) {
    invalidateCachePrefix('products:');
  }

  sendOrderConfirmationEmail(order).catch((mailErr) => {
    console.warn('Order confirmation email skipped:', mailErr.message);
  });

  notifyAdminOfNewOrder(order).catch((waErr) => {
    console.warn('WhatsApp order notification skipped:', waErr.message);
  });

  return { order, alreadyFinalized: false };
}

router.get('/payment-config', (_req, res) => {
  const { enabled, keyId } = getRazorpayConfig();
  return res.json({
    razorpayEnabled: enabled,
    keyId: enabled ? keyId : '',
    currency: 'INR',
  });
});

router.post('/razorpay/create', orderRateLimit, optionalCustomer, async (req, res) => {
  try {
    const { keyId, enabled } = getRazorpayConfig();
    if (!enabled) {
      return res.status(503).json({
        error:
          'Razorpay is not configured yet. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to server/.env or choose Cash on Delivery.',
      });
    }

    const { customerName, email, phone, address, city, promoCode, items } = req.body || {};
    validateDeliveryDetails(req.body);

    const summary = await prepareOrderSummary(Product, items, promoCode);
    const amountPaise = Math.round(summary.total * 100);
    const orderNumber = generateOrderNumber();

    const rzpOrder = await createRazorpayOrder({
      amountPaise,
      currency: 'INR',
      receipt: orderNumber,
      notes: {
        orderNumber,
        email: email.trim().toLowerCase(),
      },
    });

    await PaymentSession.create({
      orderNumber,
      razorpayOrderId: rzpOrder.id,
      customerId: req.customer?.sub || null,
      customerName: customerName.trim(),
      email: email.trim().toLowerCase(),
      phone: phone.trim(),
      address: address.trim(),
      city: city.trim(),
      promoCode: summary.cleanCode,
      subtotal: summary.subtotal,
      discountAmount: summary.discountAmount,
      shippingAmount: summary.shippingAmount,
      total: summary.total,
      amountPaise,
      currency: rzpOrder.currency || 'INR',
      items: summary.normalizedItems,
    });

    return res.status(201).json({
      keyId,
      razorpayOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency || 'INR',
      orderNumber,
      total: summary.total,
      prefill: {
        name: customerName.trim(),
        email: email.trim().toLowerCase(),
        contact: phone.trim(),
      },
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

router.post('/razorpay/verify', orderRateLimit, optionalCustomer, async (req, res) => {
  try {
    const {
      razorpay_order_id: razorpayOrderId,
      razorpay_payment_id: razorpayPaymentId,
      razorpay_signature: razorpaySignature,
    } = req.body || {};

    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return res.status(400).json({ error: 'Missing Razorpay payment verification details.' });
    }

    const { enabled, keySecret } = getRazorpayConfig();
    if (!enabled) {
      return res.status(503).json({ error: 'Razorpay is not configured on the server.' });
    }

    const isValid = verifyRazorpaySignature({
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      keySecret,
    });

    if (!isValid) {
      return res.status(400).json({ error: 'Payment signature verification failed.' });
    }

    const { order, alreadyFinalized } = await finalizeRazorpayOrder({
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    });

    return res.status(alreadyFinalized ? 200 : 201).json(sanitizeOrderForCustomer(order));
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

router.post('/razorpay/webhook', async (req, res) => {
  try {
    const { webhookSecret } = getRazorpayConfig();
    if (!webhookSecret) {
      return res.status(503).json({ error: 'Razorpay webhook secret is not configured.' });
    }

    const signature = req.get('x-razorpay-signature');
    if (!verifyRazorpayWebhookSignature({ rawBody: req.rawBody, signature, webhookSecret })) {
      return res.status(400).json({ error: 'Invalid Razorpay webhook signature.' });
    }

    const event = req.body?.event;
    const paymentEntity = req.body?.payload?.payment?.entity;
    const orderEntity = req.body?.payload?.order?.entity;
    const razorpayOrderId = paymentEntity?.order_id || orderEntity?.id;
    const razorpayPaymentId = paymentEntity?.id || '';

    if ((event === 'payment.captured' || event === 'order.paid') && razorpayOrderId && razorpayPaymentId) {
      const hasSession = await PaymentSession.exists({ razorpayOrderId });
      if (hasSession) {
        await finalizeRazorpayOrder({ razorpayOrderId, razorpayPaymentId });
      }
    } else if (event === 'payment.failed' && razorpayOrderId) {
      await PaymentSession.updateOne(
        { razorpayOrderId, status: 'created' },
        { $set: { status: 'failed', razorpayPaymentId } }
      );
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error('Razorpay webhook error:', err.message);
    return res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/', orderRateLimit, optionalCustomer, async (req, res) => {
  try {
    const {
      customerName,
      email,
      phone,
      address,
      city,
      paymentMethod,
      promoCode,
      items,
    } = req.body || {};

    if (paymentMethod === 'Razorpay') {
      return res.status(400).json({
        error: 'Online Razorpay orders must be completed through Razorpay verification.',
      });
    }

    validateDeliveryDetails(req.body);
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
        paymentMethod: paymentMethod || 'COD',
        paymentStatus: 'pending',
        promoCode: summary.cleanCode,
        subtotal: summary.subtotal,
        discountAmount: summary.discountAmount,
        shippingAmount: summary.shippingAmount,
        total: summary.total,
        items: summary.normalizedItems,
      });
    } catch (createErr) {
      await rollbackStockDeductions(Product, appliedDeductions);
      throw createErr;
    }

    if (appliedDeductions.length > 0) {
      invalidateCachePrefix('products:');
    }

    sendOrderConfirmationEmail(order).catch((mailErr) => {
      console.warn('Order confirmation email skipped:', mailErr.message);
    });

    notifyAdminOfNewOrder(order).catch((waErr) => {
      console.warn('WhatsApp order notification skipped:', waErr.message);
    });

    return res.status(201).json(sanitizeOrderForCustomer(order));
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

router.get('/', requireAdmin, async (req, res) => {
  try {
    const filter = {};
    if (req.query.status && req.query.status !== 'all') {
      filter.status = req.query.status;
    }
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 200)));
    const orders = await Order.find(filter)
      .select('-whatsappNotification.lockExpiresAt')
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    return res.json(orders);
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

router.post('/:id/whatsapp-retry', requireAdmin, async (req, res) => {
  try {
    const existing = await Order.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (existing.whatsappNotification?.status === 'sent') {
      return res.status(409).json({
        error: 'WhatsApp notification has already been sent for this order.',
        order: existing,
      });
    }

    const result = await notifyAdminOfNewOrder(existing, { isRetry: true });
    if (result.skipped) {
      return res.status(result.alreadySent ? 409 : 400).json({
        error: result.reason,
        order: existing,
      });
    }

    const updatedOrder = result.order || (await Order.findById(existing._id));
    if (!result.sent) {
      return res.status(502).json({
        error: result.errorMessage || 'WhatsApp notification retry failed.',
        errorCode: result.errorCode || 'WHATSAPP_RETRY_FAILED',
        order: updatedOrder,
      });
    }

    return res.json({
      ok: true,
      messageId: result.messageId,
      order: updatedOrder,
    });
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
