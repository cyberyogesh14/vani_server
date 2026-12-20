import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { hashToken } from '../services/firebaseAdmin.js';

export const CHECKOUT_SESSION_COOKIE_NAME = 'vg_checkout_session';
export const CHECKOUT_PROOF_TTL_SECONDS = 15 * 60;
const CHECKOUT_PROOF_ROLE = 'checkout_phone_proof';

function parseCookieHeader(cookieHeader = '', targetName = '') {
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name === targetName) {
      const val = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return '';
}

export function ensureCheckoutSessionKey(req, res) {
  if (req.customer?.sub) {
    return {
      userId: String(req.customer.sub),
      sessionKey: `user:${req.customer.sub}`,
    };
  }

  let sessionId = parseCookieHeader(req.headers?.cookie || '', CHECKOUT_SESSION_COOKIE_NAME);
  if (!sessionId) {
    sessionId = crypto.randomBytes(16).toString('hex');
  }

  if (res && typeof res.cookie === 'function') {
    const isProd = process.env.NODE_ENV === 'production';
    res.cookie(CHECKOUT_SESSION_COOKIE_NAME, sessionId, {
      httpOnly: true,
      sameSite: isProd ? 'none' : 'lax',
      secure: isProd,
      path: '/',
      maxAge: 24 * 60 * 60 * 1000,
    });
  }

  return {
    userId: null,
    sessionKey: `guest:${sessionId}`,
  };
}

export function resolveCheckoutSessionKey(req) {
  if (req.customer?.sub) {
    return {
      userId: String(req.customer.sub),
      sessionKey: `user:${req.customer.sub}`,
    };
  }
  const sessionId = parseCookieHeader(req.headers?.cookie || '', CHECKOUT_SESSION_COOKIE_NAME);
  return {
    userId: null,
    sessionKey: sessionId ? `guest:${sessionId}` : '',
  };
}

/**
 * Signs a short-lived, single-use checkout phone verification proof JWT.
 * Uses a distinct `role` so it can NEVER be accepted as a customer or admin login JWT.
 */
export function signCheckoutVerificationToken({ phone, firebaseUid, sessionKey, userId = null }) {
  const jti = crypto.randomBytes(18).toString('hex');
  const expiresAt = new Date(Date.now() + CHECKOUT_PROOF_TTL_SECONDS * 1000);
  const token = jwt.sign(
    {
      role: CHECKOUT_PROOF_ROLE,
      phone,
      firebaseUid,
      sessionKey: sessionKey || '',
      userId: userId || null,
      jti,
    },
    process.env.JWT_SECRET,
    { expiresIn: CHECKOUT_PROOF_TTL_SECONDS }
  );

  return {
    token,
    jti,
    jtiHash: hashToken(`checkout_proof:${jti}`),
    expiresAt,
  };
}

export function verifyCheckoutVerificationToken(token, { expectedPhone, req } = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    const err = new Error('Please verify your mobile number via SMS OTP before placing your order.');
    err.status = 400;
    throw err;
  }

  let payload;
  try {
    payload = jwt.verify(token.trim(), process.env.JWT_SECRET);
  } catch (jwtErr) {
    const expired = jwtErr?.name === 'TokenExpiredError';
    const err = new Error(
      expired
        ? 'Mobile verification has expired. Please verify your mobile number again.'
        : 'Invalid mobile verification token. Please verify your mobile number again.'
    );
    err.status = expired ? 410 : 403;
    throw err;
  }

  if (payload?.role !== CHECKOUT_PROOF_ROLE || !payload?.jti || !payload?.phone) {
    const err = new Error('Invalid mobile verification token.');
    err.status = 403;
    throw err;
  }

  if (expectedPhone && payload.phone !== expectedPhone) {
    const err = new Error('Checkout phone number does not match the verified mobile number.');
    err.status = 400;
    throw err;
  }

  if (req) {
    if (payload.userId && req.customer?.sub && String(payload.userId) !== String(req.customer.sub)) {
      const err = new Error('You are not authorized to use this mobile verification session.');
      err.status = 403;
      throw err;
    }
    if (payload.sessionKey) {
      const caller = resolveCheckoutSessionKey(req);
      if (caller.sessionKey && caller.sessionKey !== payload.sessionKey) {
        const err = new Error('Mobile verification session does not match the current user or checkout session.');
        err.status = 403;
        throw err;
      }
      if (!caller.sessionKey && payload.sessionKey.startsWith('guest:')) {
        const err = new Error('Mobile verification session could not be verified. Please verify your number again.');
        err.status = 403;
        throw err;
      }
    }
  }

  return {
    phone: payload.phone,
    firebaseUid: payload.firebaseUid || '',
    jti: payload.jti,
    jtiHash: hashToken(`checkout_proof:${payload.jti}`),
    expiresAt: payload.exp ? new Date(payload.exp * 1000) : new Date(Date.now() + CHECKOUT_PROOF_TTL_SECONDS * 1000),
  };
}
