import express from 'express';
import multer from 'multer';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import Subscriber from '../models/Subscriber.js';
import Customer from '../models/Customer.js';
import { requireAdmin } from '../middleware/auth.js';
import { uploadProductImage } from '../utils/cloudinary.js';
import {
  getStorePickupSettings,
  SELF_PICKUP_PIN_CODE,
  updateStorePickupSettings,
} from '../config/fulfilment.js';

const router = express.Router();

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      return cb(new Error('Please upload a JPG, PNG, WebP, or AVIF image.'));
    }
    return cb(null, true);
  },
});

router.get('/overview', requireAdmin, async (_req, res) => {
  try {
    const [productsCount, orderStats, subscribersCount, customersCount] = await Promise.all([
      Product.countDocuments(),
      Order.aggregate([
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            pendingOrders: {
              $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] },
            },
            revenue: {
              $sum: { $cond: [{ $ne: ['$status', 'cancelled'] }, '$total', 0] },
            },
          },
        },
      ]),
      Subscriber.countDocuments(),
      Customer.countDocuments(),
    ]);

    const summary = orderStats[0] || { totalOrders: 0, pendingOrders: 0, revenue: 0 };

    return res.json({
      revenue: summary.revenue,
      totalOrders: summary.totalOrders,
      pendingOrders: summary.pendingOrders,
      productsCount,
      subscribersCount,
      customersCount,
    });
  } catch (err) {
    return res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
});

router.get('/customers', requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 500));
    const hasPage = req.query.page !== undefined;
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const skip = hasPage ? (page - 1) * limit : 0;

    const [customers, totalCustomers, idAgg, emailAgg] = await Promise.all([
      Customer.find().sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Customer.countDocuments(),
      Order.aggregate([
        { $match: { customerId: { $ne: null } } },
        {
          $group: {
            _id: { $toString: '$customerId' },
            ordersCount: { $sum: 1 },
            totalSpent: {
              $sum: { $cond: [{ $ne: ['$status', 'cancelled'] }, '$total', 0] },
            },
            lastOrderAt: { $max: '$createdAt' },
          },
        },
      ]),
      Order.aggregate([
        { $match: { customerId: null } },
        {
          $group: {
            _id: { $toLower: '$email' },
            ordersCount: { $sum: 1 },
            totalSpent: {
              $sum: { $cond: [{ $ne: ['$status', 'cancelled'] }, '$total', 0] },
            },
            lastOrderAt: { $max: '$createdAt' },
          },
        },
      ]),
    ]);

    const statsByCustomerId = new Map(idAgg.map((row) => [row._id, row]));
    const statsByEmail = new Map(emailAgg.map((row) => [row._id, row]));

    const enriched = customers.map((c) => {
      const idStats = statsByCustomerId.get(String(c._id));
      const emailStats = statsByEmail.get(c.email?.toLowerCase());
      const ordersCount = (idStats?.ordersCount || 0) + (emailStats?.ordersCount || 0);
      const totalSpent = (idStats?.totalSpent || 0) + (emailStats?.totalSpent || 0);
      const dates = [idStats?.lastOrderAt, emailStats?.lastOrderAt].filter(Boolean);
      const lastOrderAt = dates.sort((a, b) => new Date(b) - new Date(a))[0] || null;

      return {
        _id: c._id,
        name: c.name,
        email: c.email,
        phone: c.phone || '',
        phoneVerified: Boolean(c.phoneVerified || c.mobileVerified),
        avatar: c.avatar || '',
        authProvider: c.authProvider || 'email',
        isVerified: Boolean(c.isVerified),
        lastLoginAt: c.lastLoginAt,
        createdAt: c.createdAt,
        ordersCount,
        totalSpent,
        lastOrderAt,
      };
    });

    const totalPages = Math.max(1, Math.ceil(totalCustomers / limit));
    res.setHeader('X-Total-Count', String(totalCustomers));
    res.setHeader('X-Page', String(page));
    res.setHeader('X-Limit', String(limit));
    res.setHeader('X-Total-Pages', String(totalPages));

    if (hasPage) {
      return res.json({ items: enriched, page, limit, total: totalCustomers, totalPages });
    }
    return res.json(enriched);
  } catch (err) {
    return res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
});

router.get('/settings', requireAdmin, async (_req, res) => {
  try {
    const settings = await getStorePickupSettings();
    return res.json({
      ...settings,
      selfPickupPinCode: SELF_PICKUP_PIN_CODE,
    });
  } catch (err) {
    return res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
});

router.put('/settings', requireAdmin, async (req, res) => {
  try {
    const pickupLocation = String(req.body?.pickupLocation || '').trim();
    if (!pickupLocation) {
      return res.status(400).json({ error: 'Pickup location is required.' });
    }
    const updated = await updateStorePickupSettings(req.body || {});
    return res.json({
      ...updated,
      selfPickupPinCode: SELF_PICKUP_PIN_CODE,
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/upload', requireAdmin, (req, res) => {
  upload.single('photo')(req, res, async (uploadErr) => {
    if (uploadErr) {
      return res.status(400).json({ error: uploadErr.message || 'Invalid image upload' });
    }
    if (!req.file?.buffer) {
      return res.status(400).json({ error: 'Please select an image file to upload.' });
    }

    try {
      const result = await uploadProductImage(req.file.buffer);
      return res.status(201).json(result);
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Cloudinary upload failed' });
    }
  });
});

export default router;
