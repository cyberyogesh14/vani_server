import crypto from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import AdminSecurity from '../models/AdminSecurity.js';
import OtpChallenge from '../models/OtpChallenge.js';
import {
  ADMIN_COOKIE_NAME,
  clearAuthCookie,
  optionalAdmin,
  requireAdmin,
  setAuthCookie,
} from '../middleware/auth.js';
import { sendOtpEmail } from '../utils/mailer.js';
import {
  evaluateOtpSend,
  formatDuration,
  generateOtp,
  hashOtp,
  MAX_VERIFY_ATTEMPTS,
  OTP_EXPIRY_MS,
  verifyOtpHash,
} from '../utils/otpPolicy.js';

const router = express.Router();
const MAX_ADMIN_LOGIN_ATTEMPTS = 5;
const ADMIN_LOCK_MS = 15 * 60 * 1000;
const ADMIN_SESSION_MS = 24 * 60 * 60 * 1000;

function safeCompare(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function getAdminConfig() {
  const adminEmail = process.env.ADMIN_EMAIL?.trim();
  const adminPassword = process.env.ADMIN_PASSWORD;
  const jwtSecret = process.env.JWT_SECRET?.trim();
  if (!adminEmail || !adminPassword || !jwtSecret) {
    return null;
  }
  return {
    adminEmail,
    adminPassword,
    adminOtpEmail: process.env.ADMIN_OTP_EMAIL?.trim() || adminEmail,
    twoFactorEnabled: process.env.ADMIN_2FA_ENABLED === 'true',
  };
}

function issueAdminSession(res, adminEmail, tokenVersion) {
  const token = jwt.sign(
    { email: adminEmail, role: 'admin', tv: tokenVersion },
    process.env.JWT_SECRET,
    { expiresIn: '24h' }
  );
  setAuthCookie(res, ADMIN_COOKIE_NAME, token, ADMIN_SESSION_MS);
  return {
    admin: { email: adminEmail, name: 'Vani Garments Admin' },
  };
}

router.post('/login', async (req, res) => {
  try {
    const cfg = getAdminConfig();
    if (!cfg) {
      return res.status(503).json({ error: 'Admin authentication is not configured.' });
    }

    const rawEmail = req.body?.email;
    const rawPassword = req.body?.password;
    if (typeof rawEmail !== 'string' || typeof rawPassword !== 'string' || !rawEmail.trim() || !rawPassword) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const sec = await AdminSecurity.findOneAndUpdate(
      { key: 'primary' },
      { $setOnInsert: { key: 'primary', failedAttempts: 0, tokenVersion: 0 } },
      { upsert: true, new: true }
    );

    if (sec.lockUntil && sec.lockUntil.getTime() > Date.now()) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((sec.lockUntil.getTime() - Date.now()) / 1000)
      );
      return res.status(429).json({
        error: `Too many failed login attempts. Try again in ${formatDuration(retryAfterSeconds)}.`,
        retryAfterSeconds,
      });
    }

    const emailMatches = safeCompare(rawEmail.trim().toLowerCase(), cfg.adminEmail.toLowerCase());
    const passwordMatches = safeCompare(rawPassword, cfg.adminPassword);

    if (!emailMatches || !passwordMatches) {
      const nextAttempts = (sec.failedAttempts || 0) + 1;
      const shouldLock = nextAttempts >= MAX_ADMIN_LOGIN_ATTEMPTS;
      await AdminSecurity.updateOne(
        { key: 'primary' },
        {
          $set: {
            failedAttempts: shouldLock ? 0 : nextAttempts,
            lockUntil: shouldLock ? new Date(Date.now() + ADMIN_LOCK_MS) : null,
          },
        }
      );
      return res.status(401).json({
        error: shouldLock
          ? 'Too many failed attempts. Admin login locked for 15 minutes.'
          : 'Invalid admin credentials',
      });
    }

    await AdminSecurity.updateOne(
      { key: 'primary' },
      { $set: { failedAttempts: 0, lockUntil: null } }
    );

    if (!cfg.twoFactorEnabled) {
      return res.json(issueAdminSession(res, cfg.adminEmail, sec.tokenVersion ?? 0));
    }

    const challengeKey = `admin:${cfg.adminEmail.toLowerCase()}`;
    const now = new Date();
    const existing = await OtpChallenge.findOneAndUpdate(
      { email: challengeKey },
      { $setOnInsert: { email: challengeKey, purpose: 'login', sendCount: 0, windowStartedAt: now } },
      { upsert: true, new: true }
    );

    const policy = evaluateOtpSend(existing, now.getTime());
    if (!policy.allowed) {
      return res.status(429).json({
        error: policy.error,
        retryAfterSeconds: policy.retryAfterSeconds,
      });
    }

    const otp = generateOtp();
    const otpHash = hashOtp(challengeKey, otp);
    const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MS);

    const reserved = await OtpChallenge.findOneAndUpdate(
      {
        email: challengeKey,
        sendCount: existing.sendCount,
        ...(existing.lastSentAt ? { lastSentAt: existing.lastSentAt } : { lastSentAt: null }),
      },
      {
        $set: {
          purpose: 'login',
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
      return res.status(429).json({ error: 'Verification request already in progress. Please wait.' });
    }

    try {
      await sendOtpEmail({
        to: cfg.adminOtpEmail,
        name: 'Vani Garments Admin',
        otp,
        purpose: 'login',
        expiryMinutes: Math.round(OTP_EXPIRY_MS / 60000),
      });
    } catch (mailErr) {
      await OtpChallenge.updateOne(
        { email: challengeKey },
        {
          $set: {
            sendCount: existing.sendCount,
            lastSentAt: existing.lastSentAt || null,
            nextResendAt: existing.nextResendAt || null,
            otpHash: existing.otpHash || '',
          },
        }
      );
      throw mailErr;
    }

    return res.json({
      requiresOtp: true,
      email: cfg.adminEmail,
      message: 'A 6-digit verification code has been sent to your admin email.',
      cooldownSeconds: policy.cooldownSeconds,
    });
  } catch (err) {
    console.error('Admin login error:', err.message);
    return res.status(500).json({ error: 'Admin login failed.' });
  }
});

router.post('/verify-otp', async (req, res) => {
  try {
    const cfg = getAdminConfig();
    if (!cfg) {
      return res.status(503).json({ error: 'Admin authentication is not configured.' });
    }

    const otp = String(req.body?.otp || '').trim();
    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({ error: 'Please enter the 6-digit verification code.' });
    }

    const challengeKey = `admin:${cfg.adminEmail.toLowerCase()}`;
    const challenge = await OtpChallenge.findOne({ email: challengeKey });
    if (!challenge || challenge.verified || !challenge.otpHash) {
      return res.status(400).json({ error: 'No active verification code found. Please sign in again.' });
    }

    if (!challenge.expiresAt || challenge.expiresAt.getTime() < Date.now()) {
      return res.status(400).json({ error: 'Verification code expired. Please sign in again.' });
    }

    if (challenge.verifyAttempts >= MAX_VERIFY_ATTEMPTS) {
      return res.status(429).json({ error: 'Too many incorrect attempts. Please sign in again.' });
    }

    const isValid = verifyOtpHash(challengeKey, otp, challenge.otpHash);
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
            : 'Too many incorrect attempts. Please sign in again.',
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
      return res.status(400).json({ error: 'Verification code already used or expired.' });
    }

    const sec = await AdminSecurity.findOne({ key: 'primary' }).select('tokenVersion').lean();
    return res.json(issueAdminSession(res, cfg.adminEmail, sec?.tokenVersion ?? 0));
  } catch (err) {
    console.error('Admin verify-otp error:', err.message);
    return res.status(500).json({ error: 'Admin verification failed.' });
  }
});

router.get('/me', optionalAdmin, (req, res) => {
  if (!req.admin) return res.json({ admin: null });
  return res.json({
    admin: { email: req.admin.email, name: 'Vani Garments Admin' },
  });
});

router.post('/logout', async (_req, res) => {
  try {
    await AdminSecurity.updateOne(
      { key: 'primary' },
      { $inc: { tokenVersion: 1 } },
      { upsert: true }
    );
  } catch {
    // Still clear client cookie even if DB bump fails
  }
  clearAuthCookie(res, ADMIN_COOKIE_NAME);
  return res.json({ ok: true });
});

export default router;
