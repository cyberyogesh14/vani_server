import express from 'express';
import Subscriber from '../models/Subscriber.js';
import { requireAdmin } from '../middleware/auth.js';
import { newsletterRateLimit } from '../middleware/rateLimit.js';

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.post('/', newsletterRateLimit, async (req, res) => {
  try {
    if (typeof req.body?.email !== 'string') {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    const email = req.body.email.trim().toLowerCase();
    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    const existing = await Subscriber.exists({ email });
    if (existing) {
      return res.status(200).json({ message: 'You’re already on the Vani Garments list.' });
    }
    await Subscriber.create({ email });
    return res.status(201).json({ message: 'Thank you — you’re on the list.' });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.get('/', requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 500));
    const hasPage = req.query.page !== undefined;
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const skip = hasPage ? (page - 1) * limit : 0;

    const [list, total] = await Promise.all([
      Subscriber.find().sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Subscriber.countDocuments(),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));
    res.setHeader('X-Total-Count', String(total));
    res.setHeader('X-Page', String(page));
    res.setHeader('X-Limit', String(limit));
    res.setHeader('X-Total-Pages', String(totalPages));

    if (hasPage) {
      return res.json({ items: list, page, limit, total, totalPages });
    }
    return res.json(list);
  } catch (err) {
    return res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
});

export default router;
