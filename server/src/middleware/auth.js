import jwt from 'jsonwebtoken';
import Customer from '../models/Customer.js';
import AdminSecurity from '../models/AdminSecurity.js';

export const ADMIN_COOKIE_NAME = 'bloom_admin_token';
export const CUSTOMER_COOKIE_NAME = 'bloom_customer_token';

function parseCookies(cookieHeader = '') {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawVal);
    } catch {
      cookies[name] = rawVal;
    }
  }
  return cookies;
}

function extractToken(req, cookieName) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[cookieName]) return cookies[cookieName];

  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

function cookieOptions() {
  const isProd = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    sameSite: isProd ? 'none' : 'lax',
    secure: isProd,
    path: '/',
  };
}

export function setAuthCookie(res, name, token, maxAgeMs) {
  res.cookie(name, token, {
    ...cookieOptions(),
    maxAge: maxAgeMs,
  });
}

export function clearAuthCookie(res, name) {
  res.clearCookie(name, cookieOptions());
}

export async function requireAdmin(req, res, next) {
  const token = extractToken(req, ADMIN_COOKIE_NAME);
  if (!token) return res.status(401).json({ error: 'Authentication required' });

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    const sec = await AdminSecurity.findOne({ key: 'primary' }).select('tokenVersion').lean();
    if ((sec?.tokenVersion ?? 0) !== (payload.tv ?? 0)) {
      clearAuthCookie(res, ADMIN_COOKIE_NAME);
      return res.status(401).json({ error: 'Admin session has been revoked. Please sign in again.' });
    }
    req.admin = payload;
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export async function requireCustomer(req, res, next) {
  const token = extractToken(req, CUSTOMER_COOKIE_NAME);
  if (!token) return res.status(401).json({ error: 'Please sign in to continue' });

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.role !== 'customer') return res.status(403).json({ error: 'Forbidden' });
    const customer = await Customer.findById(payload.sub).select('tokenVersion isVerified').lean();
    if (!customer || !customer.isVerified || customer.tokenVersion !== (payload.tv ?? 0)) {
      clearAuthCookie(res, CUSTOMER_COOKIE_NAME);
      return res.status(401).json({ error: 'Session expired. Please sign in again.' });
    }
    req.customer = payload;
    return next();
  } catch {
    return res.status(401).json({ error: 'Session expired. Please sign in again.' });
  }
}

export async function optionalAdmin(req, _res, next) {
  const token = extractToken(req, ADMIN_COOKIE_NAME);
  if (!token) return next();

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.role === 'admin') {
      const sec = await AdminSecurity.findOne({ key: 'primary' }).select('tokenVersion').lean();
      if ((sec?.tokenVersion ?? 0) === (payload.tv ?? 0)) {
        req.admin = payload;
      }
    }
  } catch {
    // Keep the probe anonymous if the token is absent or expired
  }
  return next();
}

export async function optionalCustomer(req, _res, next) {
  const token = extractToken(req, CUSTOMER_COOKIE_NAME);
  if (!token) return next();

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.role === 'customer') {
      const customer = await Customer.findById(payload.sub).select('tokenVersion isVerified').lean();
      if (customer && customer.isVerified && customer.tokenVersion === (payload.tv ?? 0)) {
        req.customer = payload;
      }
    }
  } catch {
    // Guest checkout remains valid if token is absent or expired
  }
  return next();
}
