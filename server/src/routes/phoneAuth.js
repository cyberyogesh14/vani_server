import express from 'express';
import Customer from '../models/Customer.js';
import VerifiedFirebaseToken from '../models/VerifiedFirebaseToken.js';
import {
  clearAuthCookie,
  CUSTOMER_COOKIE_NAME,
} from '../middleware/auth.js';
import { requireFirebasePhoneToken } from '../middleware/firebaseAuth.js';
import { firebaseAuthRateLimit } from '../middleware/rateLimit.js';
import { attachCustomerSession } from './customerAuth.js';
import { isFirebaseAdminConfigured } from '../services/firebaseAdmin.js';
import { normalizeIndianMobile } from '../utils/phone.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from '../utils/password.js';

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function consumeFirebaseTokenOnce(firebaseUser, purpose) {
  try {
    await VerifiedFirebaseToken.create({
      tokenHash: firebaseUser.tokenHash,
      firebaseUid: firebaseUser.uid,
      phone: firebaseUser.phone,
      purpose,
      expiresAt: firebaseUser.expiresAt,
    });
    return true;
  } catch (err) {
    if (err?.code === 11000) {
      return false;
    }
    throw err;
  }
}

async function releaseFirebaseToken(tokenHash) {
  await VerifiedFirebaseToken.deleteOne({ tokenHash }).catch(() => {});
}

function handlePhoneAuthError(res, err, fallback = 'Authentication failed.') {
  const status = err?.status || 500;
  const message =
    status >= 500 && process.env.NODE_ENV === 'production'
      ? 'Phone authentication service is temporarily unavailable. Please try again.'
      : err?.message || fallback;

  return res.status(status).json({
    error: message,
    ...(err?.code ? { code: err.code } : {}),
  });
}

router.get('/phone/config', (_req, res) => {
  return res.json({
    firebaseEnabled: isFirebaseAdminConfigured(),
  });
});

/**
 * Customer Registration via Firebase Phone Authentication.
 * Creates the MongoDB customer ONLY after Firebase Admin SDK verifies the ID token.
 * Preserves existing scrypt password hashing and registration fields.
 */
router.post(
  '/register/firebase',
  firebaseAuthRateLimit,
  requireFirebasePhoneToken({ maxAgeSeconds: 600 }),
  async (req, res) => {
    const firebaseUser = req.firebaseUser;
    let consumed = false;
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';

      if (name.length < 2) {
        return res.status(400).json({ error: 'Please enter your full name (at least 2 characters).' });
      }
      if (!email || !EMAIL_RE.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }

      const pwdCheck = validatePasswordStrength(password);
      if (!pwdCheck.valid) {
        return res.status(400).json({ error: pwdCheck.error });
      }

      const phone = firebaseUser.phone;
      const firebaseUid = firebaseUser.uid;

      const existing = await Customer.findOne({
        $or: [{ email }, { mobile: phone }, { phone }, { firebaseUid }],
      })
        .select('_id email mobile phone firebaseUid')
        .lean();

      if (existing) {
        return res.status(409).json({
          error:
            existing.email === email
              ? 'An account with this email is already registered.'
              : 'This mobile number is already registered. Please sign in instead.',
        });
      }

      consumed = await consumeFirebaseTokenOnce(firebaseUser, 'registration');
      if (!consumed) {
        return res.status(409).json({
          error: 'This phone verification token has already been used. Please verify your mobile number again.',
          code: 'firebase_token_replayed',
        });
      }

      const passwordHash = hashPassword(password);
      const customer = await Customer.create({
        name,
        email,
        phone,
        phoneVerified: true,
        mobile: phone,
        mobileVerified: true,
        firebaseUid,
        passwordHash,
        authProvider: 'mobile',
        isVerified: true,
        lastLoginAt: new Date(),
      });

      return res.status(201).json(attachCustomerSession(res, customer));
    } catch (err) {
      if (consumed) {
        await releaseFirebaseToken(firebaseUser.tokenHash);
      }
      if (err?.code === 11000) {
        return res.status(409).json({ error: 'An account with this email or mobile number already exists.' });
      }
      return handlePhoneAuthError(res, err, 'Unable to complete registration.');
    }
  }
);

/**
 * Customer Login via Firebase Phone Authentication.
 * Finds the existing customer by verified firebaseUid or mobile/phone number.
 * Does NOT create duplicate customer accounts.
 * Issues existing backend JWT cookie only after successful verification.
 */
router.post(
  '/login/firebase',
  firebaseAuthRateLimit,
  requireFirebasePhoneToken({ maxAgeSeconds: 600 }),
  async (req, res) => {
    const firebaseUser = req.firebaseUser;
    let consumed = false;
    try {
      const phone = firebaseUser.phone;
      const firebaseUid = firebaseUser.uid;

      const byUid = await Customer.findOne({ firebaseUid });
      const byPhone = await Customer.findOne({
        $or: [{ mobile: phone }, { phone }],
      });

      if (byUid && byPhone && String(byUid._id) !== String(byPhone._id)) {
        return res.status(409).json({
          error: 'This phone verification conflicts with an existing account. Please contact support.',
          code: 'firebase_account_conflict',
        });
      }

      const customer = byUid || byPhone;
      if (!customer) {
        return res.status(404).json({
          error: 'No customer account found with this mobile number. Please create an account first.',
        });
      }

      // Prevent unauthorized account linking if the account is bound to a different Firebase UID
      if (customer.firebaseUid && customer.firebaseUid !== firebaseUid) {
        return res.status(409).json({
          error: 'This account is linked to a different phone verification identity. Please contact support.',
          code: 'firebase_uid_mismatch',
        });
      }

      // Ensure phone ownership matches if looked up by firebaseUid
      const storedPhone = customer.mobile || customer.phone || '';
      if (storedPhone) {
        try {
          const normalizedStored = normalizeIndianMobile(storedPhone);
          if (normalizedStored !== phone) {
            return res.status(403).json({
              error: 'Verified phone number does not match this customer account.',
              code: 'firebase_phone_mismatch',
            });
          }
        } catch {
          // Existing phone value was non-standard; update safely below
        }
      }

      consumed = await consumeFirebaseTokenOnce(firebaseUser, 'login');
      if (!consumed) {
        return res.status(409).json({
          error: 'This phone verification token has already been used. Please verify your mobile number again.',
          code: 'firebase_token_replayed',
        });
      }

      if (!customer.firebaseUid) customer.firebaseUid = firebaseUid;
      customer.mobile = phone;
      customer.phone = phone;
      customer.mobileVerified = true;
      customer.phoneVerified = true;
      customer.isVerified = true;
      customer.lastLoginAt = new Date();
      await customer.save();

      return res.json(attachCustomerSession(res, customer));
    } catch (err) {
      if (consumed) {
        await releaseFirebaseToken(firebaseUser.tokenHash);
      }
      if (err?.code === 11000) {
        return res.status(409).json({
          error: 'Unable to link this phone number due to a duplicate account conflict.',
        });
      }
      return handlePhoneAuthError(res, err, 'Mobile OTP login failed.');
    }
  }
);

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
    return handlePhoneAuthError(res, err, 'Sign in failed.');
  }
});

/**
 * Forgot Password Reset via Firebase Phone Authentication.
 * Allows password reset ONLY after backend verifies the Firebase ID token.
 * Invalidates all existing JWT sessions (increments tokenVersion).
 * Never reveals whether an account exists for the verified mobile number.
 */
router.post(
  '/password/reset/firebase',
  firebaseAuthRateLimit,
  requireFirebasePhoneToken({ maxAgeSeconds: 600 }),
  async (req, res) => {
    const firebaseUser = req.firebaseUser;
    let consumed = false;
    const genericMessage =
      'If an account is associated with this verified mobile number, your password has been updated. Please sign in with your new password.';

    try {
      const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
      const pwdCheck = validatePasswordStrength(newPassword);
      if (!pwdCheck.valid) {
        return res.status(400).json({ error: pwdCheck.error });
      }

      consumed = await consumeFirebaseTokenOnce(firebaseUser, 'forgot_password');
      if (!consumed) {
        return res.status(409).json({
          error: 'This phone verification token has already been used. Please verify your mobile number again.',
          code: 'firebase_token_replayed',
        });
      }

      const phone = firebaseUser.phone;
      const firebaseUid = firebaseUser.uid;

      const customer = await Customer.findOne({
        $or: [{ firebaseUid }, { mobile: phone }, { phone }],
      });

      // Do not reveal whether an account exists
      if (!customer) {
        clearAuthCookie(res, CUSTOMER_COOKIE_NAME);
        return res.json({ ok: true, message: genericMessage });
      }

      // If linked to a different Firebase UID, refuse silently to avoid leaking existence
      if (customer.firebaseUid && customer.firebaseUid !== firebaseUid) {
        clearAuthCookie(res, CUSTOMER_COOKIE_NAME);
        return res.json({ ok: true, message: genericMessage });
      }

      customer.passwordHash = hashPassword(newPassword);
      customer.tokenVersion = Number(customer.tokenVersion || 0) + 1;
      if (!customer.firebaseUid) {
        const uidTaken = await Customer.exists({ firebaseUid, _id: { $ne: customer._id } });
        if (!uidTaken) customer.firebaseUid = firebaseUid;
      }
      customer.phoneVerified = true;
      customer.mobileVerified = true;
      if (!customer.mobile) customer.mobile = phone;
      if (!customer.phone) customer.phone = phone;
      await customer.save();

      // Do not auto-login; invalidate existing customer cookie if present
      clearAuthCookie(res, CUSTOMER_COOKIE_NAME);

      return res.json({ ok: true, message: genericMessage });
    } catch (err) {
      if (consumed) {
        await releaseFirebaseToken(firebaseUser.tokenHash);
      }
      return handlePhoneAuthError(res, err, 'Unable to reset password.');
    }
  }
);

export default router;
