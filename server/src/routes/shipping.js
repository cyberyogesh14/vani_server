import express from 'express';
import Order, { sanitizeOrderForCustomer } from '../models/Order.js';
import Product from '../models/Product.js';
import { optionalAdmin, optionalCustomer, requireAdmin } from '../middleware/auth.js';
import { FULFILMENT_METHODS, isSelfPickupPinCode, SELF_PICKUP_PIN_CODE } from '../config/fulfilment.js';
import { restoreOrderStock } from '../utils/productStock.js';
import { invalidateCachePrefix } from '../utils/cache.js';
import { sendOrderStatusEmail } from '../utils/mailer.js';
import {
  createBookMyDocketShipment,
  getBookMyDocketConfig,
  isBookMyDocketConfigured,
  mapBookMyDocketStatusToOrderStatus,
  trackBookMyDocketShipment,
  verifyBookMyDocketWebhookSecret,
} from '../services/bookMyDocket.js';

const router = express.Router();

function formatServerError(err, fallback = 'Shipping request failed.') {
  if (process.env.NODE_ENV === 'production' && (!err?.status || err.status >= 500)) {
    return 'Internal server error';
  }
  return err?.message || fallback;
}

router.get('/status', requireAdmin, (_req, res) => {
  const cfg = getBookMyDocketConfig();
  return res.json({
    provider: 'BookMyDocket',
    configured: isBookMyDocketConfigured(),
    baseUrl: cfg.baseUrl,
    pickupLocation: cfg.pickupLocation,
    selfPickupPinCode: SELF_PICKUP_PIN_CODE,
  });
});

router.post('/bookmydocket/book/:orderId', requireAdmin, async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    if (
      order.fulfilmentMethod === FULFILMENT_METHODS.SELF_PICKUP ||
      isSelfPickupPinCode(order.pinCode)
    ) {
      return res.status(400).json({
        error: `BookMyDocket shipment is only for home-delivery orders outside Kaithal (${SELF_PICKUP_PIN_CODE}).`,
      });
    }

    if (order.status === 'cancelled') {
      return res.status(400).json({ error: 'Cancelled orders cannot be booked for shipping.' });
    }

    if (order.paymentMethod === 'UPI' && order.paymentStatus !== 'verified') {
      return res.status(400).json({
        error: 'UPI payment must be manually verified before booking a courier shipment.',
      });
    }

    if (order.awbNumber) {
      return res.status(409).json({
        error: `Shipment is already booked with AWB ${order.awbNumber}.`,
        order,
      });
    }

    const shipment = await createBookMyDocketShipment(order, req.body || {});
    const previousStatus = order.status;

    order.awbNumber = shipment.awbNumber;
    order.courierName = shipment.courierName;
    order.labelUrl = shipment.labelUrl;
    order.trackingUrl = shipment.trackingUrl;
    order.bmdRequestId = shipment.requestId;
    order.bmdShipmentId = shipment.shipmentId;
    order.trackingStatus = shipment.trackingStatus || 'booked';
    order.trackingUpdatedAt = new Date();
    if (order.status === 'pending' || order.status === 'confirmed') {
      order.status = 'shipped';
    }
    await order.save();

    if (previousStatus !== order.status) {
      sendOrderStatusEmail(order).catch((mailErr) => {
        console.warn('Order status email skipped:', mailErr.message);
      });
    }

    return res.status(201).json({ order, shipment });
  } catch (err) {
    return res.status(err.status || 500).json({
      error: formatServerError(err),
      ...(err.code ? { code: err.code } : {}),
      ...(err.requestId ? { requestId: err.requestId } : {}),
    });
  }
});

router.get('/track/:orderId', optionalAdmin, optionalCustomer, async (req, res) => {
  try {
    if (!req.admin && !req.customer) {
      return res.status(401).json({ error: 'Authentication required to track order.' });
    }

    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    if (!req.admin) {
      const ownsById = order.customerId && String(order.customerId) === String(req.customer.sub);
      const ownsByEmail =
        order.email && req.customer.email && order.email.toLowerCase() === req.customer.email.toLowerCase();
      if (!ownsById && !ownsByEmail) {
        return res.status(403).json({ error: 'Forbidden' });
      }
    }

    if (order.fulfilmentMethod === FULFILMENT_METHODS.SELF_PICKUP) {
      return res.status(400).json({
        error: 'Self-pickup orders are collected at our Kaithal store and do not have courier tracking.',
      });
    }

    let liveTracking = null;
    if (order.awbNumber && isBookMyDocketConfigured()) {
      liveTracking = await trackBookMyDocketShipment(order.awbNumber);
      if (liveTracking.trackingStatus) {
        order.trackingStatus = liveTracking.trackingStatus;
        order.trackingUpdatedAt = new Date();
        if (liveTracking.trackingUrl) order.trackingUrl = liveTracking.trackingUrl;
        if (liveTracking.courierName) order.courierName = liveTracking.courierName;
        await order.save();
      }
    }

    return res.json({
      order: req.admin ? order : sanitizeOrderForCustomer(order),
      tracking: liveTracking || {
        awbNumber: order.awbNumber || '',
        courierName: order.courierName || '',
        trackingStatus: order.trackingStatus || order.status,
        trackingUrl: order.trackingUrl || '',
        checkpoints: [],
      },
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: formatServerError(err) });
  }
});

router.post('/bookmydocket/webhook', async (req, res) => {
  try {
    const cfg = getBookMyDocketConfig();
    if (process.env.NODE_ENV === 'production' && !cfg.webhookSecret) {
      return res.status(503).json({ error: 'BookMyDocket webhook secret is not configured.' });
    }
    if (!verifyBookMyDocketWebhookSecret(req.headers)) {
      return res.status(401).json({ error: 'Invalid BookMyDocket webhook signature.' });
    }

    const awb = typeof req.body?.awb_number === 'string'
      ? req.body.awb_number.trim()
      : typeof req.body?.awb === 'string'
        ? req.body.awb.trim()
        : '';
    const orderNumber = typeof req.body?.order_id === 'string' ? req.body.order_id.trim() : '';
    const rawStatus = typeof req.body?.status === 'string'
      ? req.body.status.trim()
      : typeof req.body?.current_status === 'string'
        ? req.body.current_status.trim()
        : '';

    if (!awb && !orderNumber) {
      return res.status(400).json({ error: 'awb_number or order_id is required.' });
    }

    const order = awb
      ? await Order.findOne({ awbNumber: awb })
      : await Order.findOne({ orderNumber });
    if (!order) {
      return res.status(404).json({ error: 'Matching order not found.' });
    }

    if (order.fulfilmentMethod === FULFILMENT_METHODS.SELF_PICKUP) {
      return res.status(400).json({ error: 'Self-pickup orders are not managed by BookMyDocket.' });
    }

    const previousStatus = order.status;
    if (rawStatus) {
      order.trackingStatus = rawStatus;
      order.trackingUpdatedAt = new Date();
      const mapped = mapBookMyDocketStatusToOrderStatus(rawStatus);
      if (mapped && order.status !== 'cancelled') {
        order.status = mapped;
      }
    }
    if (typeof req.body?.tracking_url === 'string' && req.body.tracking_url.trim()) {
      order.trackingUrl = req.body.tracking_url.trim();
    }

    await order.save();

    if (previousStatus !== 'cancelled' && order.status === 'cancelled') {
      await restoreOrderStock(Product, order.items);
      invalidateCachePrefix('products:');
    }

    if (previousStatus !== order.status) {
      sendOrderStatusEmail(order).catch((mailErr) => {
        console.warn('Webhook status email skipped:', mailErr.message);
      });
    }

    return res.json({ ok: true, orderNumber: order.orderNumber, status: order.status });
  } catch (err) {
    return res.status(err.status || 500).json({ error: formatServerError(err) });
  }
});

export default router;
