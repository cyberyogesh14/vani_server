import crypto from 'node:crypto';

export const MAX_OTPS_PER_USER = 5;
export const OTP_WINDOW_MS = 24 * 60 * 60 * 1000;
export const OTP_EXPIRY_MS = 10 * 60 * 1000;
export const MAX_VERIFY_ATTEMPTS = 5;
export const RESEND_COOLDOWN_MINUTES = [1, 5, 10, 15];

function getOtpSecret() {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret || secret.length < 32 || secret === 'bloom_and_blush_secret_key_change_me') {
    throw new Error('JWT_SECRET must be configured with at least 32 characters.');
  }
  return secret;
}

export function assertSecurityConfig() {
  getOtpSecret();
}

export function canonicalizeOtpEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  const atIdx = clean.lastIndexOf('@');
  if (atIdx <= 0) return clean;
  let local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    const plusIdx = local.indexOf('+');
    if (plusIdx !== -1) local = local.slice(0, plusIdx);
    local = local.replace(/\./g, '');
    return `${local}@gmail.com`;
  }
  return clean;
}

export function generateOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

export function hashOtp(email, otp) {
  return crypto
    .createHmac('sha256', getOtpSecret())
    .update(`${String(email).trim().toLowerCase()}:${String(otp).trim()}`)
    .digest('hex');
}

export function verifyOtpHash(email, otp, expectedHash) {
  if (!expectedHash) return false;
  const candidate = hashOtp(email, otp);
  const a = Buffer.from(candidate, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.ceil(totalSeconds));
  const hours = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const rem = secs % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0 && rem > 0) return `${mins}m ${rem}s`;
  if (mins > 0) return `${mins}m`;
  return `${rem}s`;
}

/**
 * Evaluates whether an OTP send/resend is allowed for the challenge state
 * and computes the next progressive cooldown (1m -> 5m -> 10m -> 15m) up to 5 OTPs.
 */
export function evaluateOtpSend(existingChallenge, nowMs = Date.now()) {
  const windowStartMs = existingChallenge?.windowStartedAt
    ? new Date(existingChallenge.windowStartedAt).getTime()
    : nowMs;
  const windowExpired = !existingChallenge || nowMs - windowStartMs >= OTP_WINDOW_MS;

  const activeWindowStartMs = windowExpired ? nowMs : windowStartMs;
  const currentCount = windowExpired ? 0 : Number(existingChallenge.sendCount || 0);

  if (currentCount >= MAX_OTPS_PER_USER) {
    const windowResetAtMs = activeWindowStartMs + OTP_WINDOW_MS;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowResetAtMs - nowMs) / 1000));
    return {
      allowed: false,
      limitReached: true,
      sendCount: currentCount,
      remainingOtps: 0,
      retryAfterSeconds,
      nextResendAt: new Date(windowResetAtMs),
      error: `Maximum limit of ${MAX_OTPS_PER_USER} OTPs reached. Try again in ${formatDuration(retryAfterSeconds)}.`,
    };
  }

  if (!windowExpired && existingChallenge?.nextResendAt) {
    const nextResendMs = new Date(existingChallenge.nextResendAt).getTime();
    if (nowMs < nextResendMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((nextResendMs - nowMs) / 1000));
      return {
        allowed: false,
        limitReached: false,
        sendCount: currentCount,
        remainingOtps: MAX_OTPS_PER_USER - currentCount,
        retryAfterSeconds,
        nextResendAt: new Date(nextResendMs),
        error: `Please wait ${formatDuration(retryAfterSeconds)} before requesting another OTP.`,
      };
    }
  }

  const nextSendCount = currentCount + 1;
  const remainingOtps = MAX_OTPS_PER_USER - nextSendCount;
  const cooldownMinutes =
    remainingOtps > 0 ? RESEND_COOLDOWN_MINUTES[nextSendCount - 1] ?? 15 : 0;
  const cooldownSeconds = cooldownMinutes * 60;
  const nextResendAt =
    cooldownSeconds > 0 ? new Date(nowMs + cooldownSeconds * 1000) : null;

  return {
    allowed: true,
    limitReached: remainingOtps === 0,
    sendCount: nextSendCount,
    remainingOtps,
    cooldownSeconds,
    nextResendAt,
    windowStartedAt: new Date(activeWindowStartMs),
  };
}
