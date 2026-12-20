import { verifyFirebaseIdToken } from '../services/firebaseAdmin.js';
import { normalizeIndianMobile } from '../utils/phone.js';

function extractFirebaseIdToken(req) {
  const authHeader = req.headers?.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  if (typeof req.body?.firebaseIdToken === 'string' && req.body.firebaseIdToken.trim()) {
    return req.body.firebaseIdToken.trim();
  }
  if (typeof req.body?.idToken === 'string' && req.body.idToken.trim()) {
    return req.body.idToken.trim();
  }
  return '';
}

/**
 * Express middleware that verifies the Firebase ID token from Authorization Bearer header
 * (or request body firebaseIdToken/idToken) and attaches req.firebaseUser.
 *
 * Explicitly rejects any client-supplied phone/mobile that does not match the
 * cryptographically verified phone_number inside the decoded Firebase ID token.
 */
export function requireFirebasePhoneToken({
  maxAgeSeconds = 600,
  checkRevoked = true,
  verifier = null,
} = {}) {
  return async function firebasePhoneTokenMiddleware(req, res, next) {
    try {
      const idToken = extractFirebaseIdToken(req);
      if (!idToken) {
        return res.status(401).json({
          error: 'Please verify your mobile number via SMS OTP first.',
          code: 'firebase_token_missing',
        });
      }

      const verified = await verifyFirebaseIdToken(idToken, {
        checkRevoked,
        maxAgeSeconds,
        verifier,
      });

      // Prevent phone-number spoofing if the client also echoed a mobile/phone field
      const claimedPhone =
        req.body?.mobile !== undefined && req.body.mobile !== ''
          ? req.body.mobile
          : req.body?.phone !== undefined && req.body.phone !== ''
            ? req.body.phone
            : null;

      if (claimedPhone !== null) {
        let normalizedClaimed = '';
        try {
          normalizedClaimed = normalizeIndianMobile(claimedPhone);
        } catch {
          return res.status(400).json({
            error: 'Provided mobile number is invalid.',
            code: 'firebase_phone_mismatch',
          });
        }
        if (normalizedClaimed !== verified.phone) {
          return res.status(403).json({
            error: 'Mobile number does not match the verified phone number.',
            code: 'firebase_phone_mismatch',
          });
        }
      }

      req.firebaseUser = verified;
      return next();
    } catch (err) {
      const status = err?.status || 401;
      const message =
        status >= 500 && process.env.NODE_ENV === 'production'
          ? 'Phone verification service is temporarily unavailable. Please try again.'
          : err?.message || 'Phone verification failed.';
      return res.status(status).json({
        error: message,
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  };
}
