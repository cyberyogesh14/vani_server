import express from 'express';
import Customer from '../models/Customer.js';
import { attachCustomerSession } from './customerAuth.js';
import { normalizeIndianMobile } from '../utils/phone.js';
import { verifyPassword } from '../utils/password.js';

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function handleAuthError(res, err, fallback = 'Authentication failed.') {
  const status = err?.status || 500;
  const message =
    status >= 500 && process.env.NODE_ENV === 'production'
      ? 'Authentication service is temporarily unavailable. Please try again.'
      : err?.message || fallback;

  return res.status(status).json({
    error: message,
    ...(err?.code ? { code: err.code } : {}),
  });
}

router.get('/phone/config', (_req, res) => {
  return res.json({
    firebaseEnabled: false,
    emailOtpEnabled: true,
  });
});

/**
 * Phone/SMS OTP endpoints are disabled; verification uses SMTP email OTP only.
 */
for (const disabledPath of ['/register/firebase', '/login/firebase', '/password/reset/firebase']) {
  router.post(disabledPath, (_req, res) => {
    return res.status(410).json({
      error: 'Phone OTP verification has been disabled. Please use email OTP verification.',
      code: 'phone_otp_disabled',
    });
  });
}

/**
 * Existing Email/Mobile + Password Login (preserved unchanged).
 */
router.post('/login/password', async (req, res) => {
  try {
    const rawIdentifier =
      typeof req.body?.identifier === 'string'
        ? req.body.identifier.trim()
        : typeof req.body?.email === 'string'
          ? req.body.email.trim()
          : typeof req.body?.mobile === 'string'
            ? req.body.mobile.trim()
            : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!rawIdentifier || !password) {
      return res.status(400).json({ error: 'Please enter your mobile/email and password.' });
    }

    let customer = null;
    if (EMAIL_RE.test(rawIdentifier.toLowerCase())) {
      customer = await Customer.findOne({ email: rawIdentifier.toLowerCase() });
    } else {
      const mobile = normalizeIndianMobile(rawIdentifier);
      customer = await Customer.findOne({ $or: [{ mobile }, { phone: mobile }] });
    }

    if (!customer || !customer.passwordHash || !verifyPassword(password, customer.passwordHash)) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    customer.lastLoginAt = new Date();
    await customer.save();

    return res.json(attachCustomerSession(res, customer));
  } catch (err) {
    return handleAuthError(res, err, 'Sign in failed.');
  }
});

export default router;
