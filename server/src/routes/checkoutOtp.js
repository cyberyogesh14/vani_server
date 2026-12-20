import express from 'express';
import VerifiedFirebaseToken from '../models/VerifiedFirebaseToken.js';
import { optionalCustomer } from '../middleware/auth.js';
import { requireFirebasePhoneToken } from '../middleware/firebaseAuth.js';
import { firebaseAuthRateLimit } from '../middleware/rateLimit.js';
import {
  ensureCheckoutSessionKey,
  signCheckoutVerificationToken,
} from '../utils/firebaseCheckoutToken.js';

const router = express.Router();

/**
 * Verifies the customer's mobile number for checkout using Firebase Admin SDK.
 * Issues a short-lived, single-use checkoutVerificationToken bound to the verified phone & session.
 *
 * CRITICAL:
 * - Never creates an order here.
 * - Never issues a customer login JWT here.
 * - Never trusts phone_number or verified=true sent directly by the client.
 */
router.post(
  '/verify-mobile',
  firebaseAuthRateLimit,
  optionalCustomer,
  requireFirebasePhoneToken({ maxAgeSeconds: 600 }),
  async (req, res) => {
    const firebaseUser = req.firebaseUser;
    try {
      // Prevent replay of the same Firebase ID token to mint multiple checkout proofs
      try {
        await VerifiedFirebaseToken.create({
          tokenHash: firebaseUser.tokenHash,
          firebaseUid: firebaseUser.uid,
          phone: firebaseUser.phone,
          purpose: 'checkout',
          expiresAt: firebaseUser.expiresAt,
        });
      } catch (dupErr) {
        if (dupErr?.code === 11000) {
          return res.status(409).json({
            error: 'This phone verification has already been used. Please verify your mobile number again.',
            code: 'firebase_token_replayed',
          });
        }
        throw dupErr;
      }

      const { userId, sessionKey } = ensureCheckoutSessionKey(req, res);
      const proof = signCheckoutVerificationToken({
        phone: firebaseUser.phone,
        firebaseUid: firebaseUser.uid,
        sessionKey,
        userId,
      });

      return res.json({
        verified: true,
        mobile: firebaseUser.phone,
        e164Phone: firebaseUser.e164Phone,
        checkoutVerificationToken: proof.token,
        expiresAt: proof.expiresAt,
      });
    } catch (err) {
      const status = err?.status || 500;
      const message =
        status >= 500 && process.env.NODE_ENV === 'production'
          ? 'Phone verification service is temporarily unavailable. Please try again.'
          : err?.message || 'Checkout mobile verification failed.';
      return res.status(status).json({
        error: message,
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  }
);

export default router;
