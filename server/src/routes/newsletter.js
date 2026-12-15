import express from 'express';
import Subscriber from '../models/Subscriber.js';
import { requireAdmin } from '../middleware/auth.js';

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.post('/', async (req, res) => {
  try {
    const email = req.body?.email?.trim()?.toLowerCase();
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

router.get('/', requireAdmin, async (_req, res) => {
  try {
    const list = await Subscriber.find().sort({ createdAt: -1 }).limit(500).lean();
    return res.json(list);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
