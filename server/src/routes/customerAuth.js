import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import Customer from '../models/Customer.js';
import OtpChallenge from '../models/OtpChallenge.js';
import Order, { sanitizeOrderForCustomer } from '../models/Order.js';
import Product from '../models/Product.js';
import {
  clearAuthCookie,
  CUSTOMER_COOKIE_NAME,
  optionalCustomer,
  requireCustomer,
  setAuthCookie,
} from '../middleware/auth.js';
import { sendOrderStatusEmail, sendOtpEmail } from '../utils/mailer.js';
import { restoreOrderStock } from '../utils/productStock.js';
import { invalidateCachePrefix } from '../utils/cache.js';
import { isValidPinCode, normalizePinCode } from '../config/fulfilment.js';
import {
  canonicalizeOtpEmail,
  evaluateOtpSend,
  generateOtp,
  hashOtp,
  MAX_OTPS_PER_USER,
  MAX_VERIFY_ATTEMPTS,
  OTP_EXPIRY_MS,
  verifyOtpHash,
} from '../utils/otpPolicy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, '../../.env');

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_RE = /^\d{6}$/;

function getGoogleClientId() {
  let id = process.env.GOOGLE_CLIENT_ID?.trim();
  if (!id || /^your[-_]/i.test(id)) {
    dotenv.config({ path: ENV_PATH, override: true });
    id = process.env.GOOGLE_CLIENT_ID?.trim();
  }
  if (!id || /^your[-_]/i.test(id)) return '';
  return id;
}

const CUSTOMER_SESSION_MS = 7 * 24 * 60 * 60 * 1000;

function signCustomerToken(customer) {
  return jwt.sign(
    {
      sub: customer._id.toString(),
      email: customer.email,
      name: customer.name,
      role: 'customer',
      tv: customer.tokenVersion ?? 0,
    },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );
}

export function attachCustomerSession(res, customer) {
  const token = signCustomerToken(customer);
  setAuthCookie(res, CUSTOMER_COOKIE_NAME, token, CUSTOMER_SESSION_MS);
  return { customer: sanitizeCustomer(customer) };
}

export function sanitizeCustomer(customer) {
  return {
    id: customer._id,
    name: customer.name,
    email: customer.email,
    phone: customer.phone || '',
    phoneVerified: Boolean(
      customer.phoneVerified && customer.phone && (!customer.mobile || customer.phone === customer.mobile)
    ),
    mobile: customer.mobile || '',
    mobileVerified: Boolean(customer.mobileVerified || customer.phoneVerified),
    firebaseUid: customer.firebaseUid || '',
    hasPassword: Boolean(customer.passwordHash),
    avatar: customer.avatar || '',
    authProvider: customer.authProvider || 'email',
    isVerified: customer.isVerified,
    addresses: customer.addresses || [],
    wishlist: customer.wishlist || [],
    cart: customer.cart || [],
    createdAt: customer.createdAt,
  };
}

async function issueOtpChallenge({
  canonicalEmail,
  targetEmail,
  mode,
  pendingName,
  pendingPhone,
  displayName,
  shouldSendEmail,
}) {
  const now = new Date();
  const existing = await OtpChallenge.findOneAndUpdate(
    { email: canonicalEmail },
    {
      $setOnInsert: {
        email: canonicalEmail,
        purpose: mode,
        sendCount: 0,
        windowStartedAt: now,
      },
    },
    { upsert: true, new: true }
  );

  const policy = evaluateOtpSend(existing, now.getTime());
  if (!policy.allowed) {
    return {
      status: 429,
      body: {
        error: policy.error,
        retryAfterSeconds: policy.retryAfterSeconds,
        nextResendAt: policy.nextResendAt,
        sendCount: policy.sendCount,
        maxOtps: MAX_OTPS_PER_USER,
        remainingOtps: policy.remainingOtps,
        limitReached: policy.limitReached,
      },
    };
  }

  const otp = generateOtp();
  const otpHash = shouldSendEmail ? hashOtp(canonicalEmail, otp) : '';
  const expiresAt = shouldSendEmail ? new Date(now.getTime() + OTP_EXPIRY_MS) : null;

  const reserved = await OtpChallenge.findOneAndUpdate(
    {
      email: canonicalEmail,
      sendCount: existing.sendCount,
      ...(existing.lastSentAt ? { lastSentAt: existing.lastSentAt } : { lastSentAt: null }),
    },
    {
      $set: {
        purpose: mode,
        pendingName,
        pendingPhone,
        otpHash,
        expiresAt,
        verifyAttempts: 0,
        sendCount: policy.sendCount,
        windowStartedAt: policy.windowStartedAt,
        lastSentAt: now,
        nextResendAt: policy.nextResendAt,
        verified: false,
      },
    },
    { new: true }
  );

  if (!reserved) {
    return {
      status: 429,
      body: {
        error: 'A verification request is already being processed. Please wait.',
        retryAfterSeconds: 5,
        sendCount: existing.sendCount,
        maxOtps: MAX_OTPS_PER_USER,
        remainingOtps: Math.max(0, MAX_OTPS_PER_USER - existing.sendCount),
        limitReached: existing.sendCount >= MAX_OTPS_PER_USER,
      },
    };
  }

  let deliveryMode = 'smtp';
  if (shouldSendEmail) {
    try {
      const sent = await sendOtpEmail({
        to: targetEmail,
        name: displayName,
        otp,
        purpose: mode,
        expiryMinutes: Math.round(OTP_EXPIRY_MS / 60000),
      });
      deliveryMode = sent.deliveryMode;
    } catch (mailErr) {
      await OtpChallenge.updateOne(
        { email: canonicalEmail },
        {
          $set: {
            sendCount: existing.sendCount,
            lastSentAt: existing.lastSentAt || null,
            nextResendAt: existing.nextResendAt || null,
            otpHash: existing.otpHash || '',
            expiresAt: existing.expiresAt || null,
          },
        }
      );
      throw mailErr;
    }
  }

  return {
    status: 200,
    body: {
      message: 'If this email is eligible, a 6-digit verification code has been sent.',
      email: targetEmail,
      purpose: mode,
      sendCount: policy.sendCount,
      maxOtps: MAX_OTPS_PER_USER,
      remainingOtps: policy.remainingOtps,
      cooldownSeconds: policy.cooldownSeconds,
      nextResendAt: policy.nextResendAt,
      expiresInSeconds: Math.round(OTP_EXPIRY_MS / 1000),
      deliveryMode,
    },
  };
}

router.post('/send-otp', async (req, res) => {
  try {
    const mode = req.body?.mode === 'signup' ? 'signup' : 'login';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const canonicalEmail = canonicalizeOtpEmail(email);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';

    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    if (mode === 'signup' && name.length < 2) {
      return res.status(400).json({ error: 'Please enter your full name (at least 2 characters).' });
    }

    const existingCustomer = await Customer.findOne({ email });
    const effectiveMode = existingCustomer ? 'login' : mode;
    const shouldSendEmail = Boolean(existingCustomer) || mode === 'signup';

    const result = await issueOtpChallenge({
      canonicalEmail,
      targetEmail: email,
      mode: effectiveMode,
      pendingName: effectiveMode === 'signup' ? name : existingCustomer?.name || '',
      pendingPhone: effectiveMode === 'signup' ? phone : existingCustomer?.phone || '',
      displayName: existingCustomer?.name || name || 'there',
      shouldSendEmail,
    });

    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error('Customer send-otp error:', err);
    return res.status(500).json({ error: 'Unable to send verification code.' });
  }
});

router.post('/resend-otp', async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const canonicalEmail = canonicalizeOtpEmail(email);
    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    const existingChallenge = await OtpChallenge.findOne({ email: canonicalEmail }).lean();
    if (!existingChallenge) {
      return res.status(400).json({ error: 'Please request an initial verification code first.' });
    }

    const existingCustomer = await Customer.findOne({ email });
    const effectiveMode = existingCustomer
      ? 'login'
      : existingChallenge.purpose === 'signup'
        ? 'signup'
        : 'login';
    const shouldSendEmail =
      Boolean(existingCustomer) ||
      (existingChallenge.purpose === 'signup' && Boolean(existingChallenge.pendingName));

    const result = await issueOtpChallenge({
      canonicalEmail,
      targetEmail: email,
      mode: effectiveMode,
      pendingName: existingChallenge.pendingName || existingCustomer?.name || '',
      pendingPhone: existingChallenge.pendingPhone || existingCustomer?.phone || '',
      displayName: existingCustomer?.name || existingChallenge.pendingName || 'there',
      shouldSendEmail,
    });

    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error('Customer resend-otp error:', err);
    return res.status(500).json({ error: 'Unable to resend verification code.' });
  }
});

router.post('/verify-otp', async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const canonicalEmail = canonicalizeOtpEmail(email);
    const otp = typeof req.body?.otp === 'string' || typeof req.body?.otp === 'number'
      ? String(req.body.otp).trim()
      : '';

    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!OTP_RE.test(otp)) {
      return res.status(400).json({ error: 'Please enter the 6-digit verification code.' });
    }

    const challenge = await OtpChallenge.findOne({ email: canonicalEmail });
    if (!challenge || challenge.verified || !challenge.otpHash) {
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }

    if (!challenge.expiresAt || challenge.expiresAt.getTime() < Date.now()) {
      return res.status(400).json({ error: 'This verification code has expired. Please request a new OTP.' });
    }

    if (challenge.verifyAttempts >= MAX_VERIFY_ATTEMPTS) {
      return res.status(429).json({
        error: 'Too many incorrect attempts for this code. Please request a new OTP.',
      });
    }

    const isValid = verifyOtpHash(canonicalEmail, otp, challenge.otpHash);
    if (!isValid) {
      const updated = await OtpChallenge.findOneAndUpdate(
        { _id: challenge._id, verified: false },
        { $inc: { verifyAttempts: 1 } },
        { new: true }
      );
      const left = Math.max(0, MAX_VERIFY_ATTEMPTS - (updated?.verifyAttempts || MAX_VERIFY_ATTEMPTS));
      return res.status(400).json({
        error:
          left > 0
            ? `Incorrect verification code. ${left} ${left === 1 ? 'attempt' : 'attempts'} left.`
            : 'Too many incorrect attempts. Please request a new OTP.',
      });
    }

    const claimed = await OtpChallenge.findOneAndUpdate(
      {
        _id: challenge._id,
        verified: false,
        otpHash: challenge.otpHash,
        expiresAt: { $gt: new Date() },
        verifyAttempts: { $lt: MAX_VERIFY_ATTEMPTS },
      },
      { $set: { verified: true, otpHash: '', expiresAt: null } },
      { new: true }
    );

    if (!claimed) {
      return res.status(400).json({ error: 'This verification code has already been used or expired.' });
    }

    let customer = await Customer.findOne({ email });
    if (!customer) {
      if (claimed.purpose !== 'signup' || !claimed.pendingName) {
        return res.status(400).json({ error: 'Unable to complete verification. Please try signing up again.' });
      }
      customer = await Customer.create({
        name: claimed.pendingName,
        email,
        phone: claimed.pendingPhone || '',
        authProvider: 'email',
        isVerified: true,
        lastLoginAt: new Date(),
      });
    } else {
      customer.isVerified = true;
      customer.lastLoginAt = new Date();
      if (customer.authProvider === 'google') {
        customer.authProvider = 'both';
      }
      await customer.save();
    }

    return res.json(attachCustomerSession(res, customer));
  } catch (err) {
    console.error('Customer verify-otp error:', err);
    return res.status(500).json({ error: 'Verification failed.' });
  }
});

router.get('/config', (_req, res) => {
  const googleClientId = getGoogleClientId();
  return res.json({
    googleEnabled: Boolean(googleClientId),
    googleClientId,
  });
});

router.post('/google', async (req, res) => {
  try {
    const clientId = getGoogleClientId();
    if (!clientId) {
      return res.status(503).json({
        error: 'Google Sign-In is not configured yet. Add GOOGLE_CLIENT_ID to server/.env.',
      });
    }

    const credential = req.body?.credential;
    if (!credential || typeof credential !== 'string') {
      return res.status(400).json({ error: 'Missing Google credential token.' });
    }

    const client = new OAuth2Client(clientId);
    const ticket = await client.verifyIdToken({
      idToken: credential,
      audience: clientId,
    });

    const payload = ticket.getPayload();
    const email = payload?.email?.trim()?.toLowerCase();
    if (!email || !payload?.email_verified) {
      return res.status(401).json({ error: 'Google account email could not be verified.' });
    }

    let customer = await Customer.findOne({ email });
    let isNewUser = false;

    if (!customer) {
      isNewUser = true;
      customer = await Customer.create({
        name: payload.name?.trim() || email.split('@')[0],
        email,
        googleId: payload.sub || '',
        avatar: payload.picture || '',
        authProvider: 'google',
        isVerified: true,
        lastLoginAt: new Date(),
      });
    } else {
      customer.googleId = payload.sub || customer.googleId;
      if (payload.picture) customer.avatar = payload.picture;
      if (!customer.name && payload.name) customer.name = payload.name.trim();
      customer.authProvider =
        customer.authProvider === 'email' ? 'both' : customer.authProvider || 'google';
      customer.isVerified = true;
      customer.lastLoginAt = new Date();
      await customer.save();
    }

    return res.status(isNewUser ? 201 : 200).json({
      ...attachCustomerSession(res, customer),
      isNewUser,
    });
  } catch (err) {
    console.error('Google auth error:', err);
    return res.status(401).json({
      error:
        process.env.NODE_ENV === 'production'
          ? 'Google sign-in failed or token expired. Please try again.'
          : `Google sign-in failed: ${err.message}`,
    });
  }
});

router.post('/logout', async (req, res) => {
  try {
    // Best-effort tokenVersion bump via existing cookie if valid
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${CUSTOMER_COOKIE_NAME}=([^;]+)`));
    if (match?.[1]) {
      const payload = jwt.verify(decodeURIComponent(match[1]), process.env.JWT_SECRET);
      if (payload?.role === 'customer' && payload?.sub) {
        await Customer.updateOne({ _id: payload.sub }, { $inc: { tokenVersion: 1 } });
      }
    }
  } catch {
    // Always clear cookie
  }
  clearAuthCookie(res, CUSTOMER_COOKIE_NAME);
  return res.json({ ok: true });
});

router.get('/me', optionalCustomer, async (req, res) => {
  if (!req.customer) return res.json({ customer: null });
  try {
    const customer = await Customer.findById(req.customer.sub);
    if (!customer) {
      return res.status(404).json({ error: 'Customer account not found.' });
    }
    return res.json({ customer: sanitizeCustomer(customer) });
  } catch (err) {
    return res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
});

router.patch('/profile', requireCustomer, async (req, res) => {
  try {
    const customer = await Customer.findById(req.customer.sub);
    if (!customer) {
      return res.status(404).json({ error: 'Customer account not found.' });
    }

    if (req.body?.name !== undefined) {
      const nextName = String(req.body.name).trim();
      if (nextName.length < 2) {
        return res.status(400).json({ error: 'Name must be at least 2 characters.' });
      }
      customer.name = nextName;
    }

    if (req.body?.phone !== undefined) {
      const nextPhone = String(req.body.phone).trim();
      if (nextPhone !== customer.phone) {
        customer.phone = nextPhone;
        customer.phoneVerified = Boolean(
          nextPhone && customer.mobileVerified && nextPhone === customer.mobile
        );
      }
    }

    await customer.save();
    return res.json({ customer: sanitizeCustomer(customer) });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/addresses', requireCustomer, async (req, res) => {
  try {
    const line1 = typeof req.body?.line1 === 'string' ? req.body.line1.trim() : '';
    const city = typeof req.body?.city === 'string' ? req.body.city.trim() : '';
    const pinCode = normalizePinCode(typeof req.body?.pinCode === 'string' ? req.body.pinCode : '');
    const label = typeof req.body?.label === 'string' && req.body.label.trim() ? req.body.label.trim() : 'Home';
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
    const isDefault = Boolean(req.body?.isDefault);

    if (!line1 || !city) {
      return res.status(400).json({ error: 'Delivery address and city are required.' });
    }
    if (pinCode && !isValidPinCode(pinCode)) {
      return res.status(400).json({ error: 'PIN code must be exactly 6 digits.' });
    }

    const customer = await Customer.findById(req.customer.sub);
    if (!customer) {
      return res.status(404).json({ error: 'Customer account not found.' });
    }

    if ((customer.addresses?.length || 0) >= 10) {
      return res.status(400).json({ error: 'You can save up to 10 delivery addresses.' });
    }

    const makeDefault = isDefault || customer.addresses.length === 0;
    if (makeDefault) {
      customer.addresses.forEach((addr) => {
        addr.isDefault = false;
      });
    }

    customer.addresses.push({ label, line1, city, pinCode, phone, isDefault: makeDefault });
    await customer.save();
    return res.status(201).json({ customer: sanitizeCustomer(customer) });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.patch('/addresses/:addressId/default', requireCustomer, async (req, res) => {
  try {
    const customer = await Customer.findById(req.customer.sub);
    if (!customer) {
      return res.status(404).json({ error: 'Customer account not found.' });
    }

    const target = customer.addresses.id(req.params.addressId);
    if (!target) {
      return res.status(404).json({ error: 'Saved address not found.' });
    }

    customer.addresses.forEach((addr) => {
      addr.isDefault = String(addr._id) === String(req.params.addressId);
    });
    await customer.save();
    return res.json({ customer: sanitizeCustomer(customer) });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/addresses/:addressId', requireCustomer, async (req, res) => {
  try {
    const customer = await Customer.findById(req.customer.sub);
    if (!customer) {
      return res.status(404).json({ error: 'Customer account not found.' });
    }

    const target = customer.addresses.id(req.params.addressId);
    if (!target) {
      return res.status(404).json({ error: 'Saved address not found.' });
    }

    const wasDefault = target.isDefault;
    target.deleteOne();
    if (wasDefault && customer.addresses.length > 0) {
      customer.addresses[0].isDefault = true;
    }

    await customer.save();
    return res.json({ customer: sanitizeCustomer(customer) });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.put('/state', requireCustomer, async (req, res) => {
  try {
    const customer = await Customer.findById(req.customer.sub);
    if (!customer) {
      return res.status(404).json({ error: 'Customer account not found.' });
    }

    if (Array.isArray(req.body?.wishlist)) {
      customer.wishlist = [...new Set(req.body.wishlist.map((id) => Number(id)).filter(Boolean))];
    }

    if (Array.isArray(req.body?.cart)) {
      const normalizedCart = [];
      for (const item of req.body.cart) {
        const productId = Number(item?.productId);
        const parsedQty = Number(item?.qty);
        if (!Number.isInteger(productId) || productId <= 0) continue;
        if (!Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 50) {
          return res.status(400).json({ error: 'Invalid cart item quantity.' });
        }
        normalizedCart.push({
          productId,
          size: typeof item?.size === 'string' && item.size.trim() ? item.size.trim().toUpperCase() : 'M',
          qty: parsedQty,
        });
      }
      customer.cart = normalizedCart;
    }

    await customer.save();
    return res.json({ wishlist: customer.wishlist, cart: customer.cart });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.get('/orders', requireCustomer, async (req, res) => {
  try {
    const orders = await Order.find({
      $or: [{ customerId: req.customer.sub }, { email: req.customer.email.toLowerCase() }],
    })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return res.json(orders.map(sanitizeOrderForCustomer));
  } catch (err) {
    return res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
});

router.post('/orders/:id/cancel', requireCustomer, async (req, res) => {
  try {
    const ownershipFilter = {
      _id: req.params.id,
      $or: [{ customerId: req.customer.sub }, { email: req.customer.email.toLowerCase() }],
    };

    const cancelled = await Order.findOneAndUpdate(
      { ...ownershipFilter, status: 'pending' },
      { status: 'cancelled' },
      { new: true }
    );

    if (!cancelled) {
      const existing = await Order.findOne(ownershipFilter);
      if (!existing) {
        return res.status(404).json({ error: 'Order not found.' });
      }
      return res.status(400).json({
        error: `This order is already ${existing.status} and cannot be cancelled.`,
      });
    }

    await restoreOrderStock(Product, cancelled.items);
    invalidateCachePrefix('products:');
    sendOrderStatusEmail(cancelled).catch((mailErr) => {
      console.warn('Order cancellation email skipped:', mailErr.message);
    });

    return res.json({ order: sanitizeOrderForCustomer(cancelled) });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

export default router;
