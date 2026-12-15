import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'test-secret-with-at-least-32-characters-123456';

import {
  assertSecurityConfig,
  canonicalizeOtpEmail,
  evaluateOtpSend,
  generateOtp,
  hashOtp,
  MAX_OTPS_PER_USER,
  OTP_WINDOW_MS,
  verifyOtpHash,
} from './otpPolicy.js';

test('enforces max 5 OTPs and 1m -> 5m -> 10m -> 15m resend cooldowns', () => {
  const t0 = 1_700_000_000_000;

  // Send #1 (initial)
  const s1 = evaluateOtpSend(null, t0);
  assert.equal(s1.allowed, true);
  assert.equal(s1.sendCount, 1);
  assert.equal(s1.remainingOtps, 4);
  assert.equal(s1.cooldownSeconds, 60);

  let challenge = {
    sendCount: s1.sendCount,
    windowStartedAt: s1.windowStartedAt,
    nextResendAt: s1.nextResendAt,
  };

  // Blocked before 1 min passes
  const blocked1 = evaluateOtpSend(challenge, t0 + 30_000);
  assert.equal(blocked1.allowed, false);
  assert.equal(blocked1.limitReached, false);
  assert.equal(blocked1.retryAfterSeconds, 30);

  // Send #2 (1st resend after 1 min) -> next cooldown 5 min
  const t1 = t0 + 60_000;
  const s2 = evaluateOtpSend(challenge, t1);
  assert.equal(s2.allowed, true);
  assert.equal(s2.sendCount, 2);
  assert.equal(s2.remainingOtps, 3);
  assert.equal(s2.cooldownSeconds, 300);

  challenge = {
    sendCount: s2.sendCount,
    windowStartedAt: s2.windowStartedAt,
    nextResendAt: s2.nextResendAt,
  };

  // Blocked at 4 min (needs 5 min)
  const blocked2 = evaluateOtpSend(challenge, t1 + 240_000);
  assert.equal(blocked2.allowed, false);
  assert.equal(blocked2.retryAfterSeconds, 60);

  // Send #3 (2nd resend after 5 min) -> next cooldown 10 min
  const t2 = t1 + 300_000;
  const s3 = evaluateOtpSend(challenge, t2);
  assert.equal(s3.allowed, true);
  assert.equal(s3.sendCount, 3);
  assert.equal(s3.remainingOtps, 2);
  assert.equal(s3.cooldownSeconds, 600);

  challenge = {
    sendCount: s3.sendCount,
    windowStartedAt: s3.windowStartedAt,
    nextResendAt: s3.nextResendAt,
  };

  // Send #4 (3rd resend after 10 min) -> next cooldown 15 min
  const t3 = t2 + 600_000;
  const s4 = evaluateOtpSend(challenge, t3);
  assert.equal(s4.allowed, true);
  assert.equal(s4.sendCount, 4);
  assert.equal(s4.remainingOtps, 1);
  assert.equal(s4.cooldownSeconds, 900);

  challenge = {
    sendCount: s4.sendCount,
    windowStartedAt: s4.windowStartedAt,
    nextResendAt: s4.nextResendAt,
  };

  // Send #5 (4th resend after 15 min) -> 5/5 used
  const t4 = t3 + 900_000;
  const s5 = evaluateOtpSend(challenge, t4);
  assert.equal(s5.allowed, true);
  assert.equal(s5.sendCount, MAX_OTPS_PER_USER);
  assert.equal(s5.remainingOtps, 0);
  assert.equal(s5.cooldownSeconds, 0);

  challenge = {
    sendCount: s5.sendCount,
    windowStartedAt: s5.windowStartedAt,
    nextResendAt: s5.nextResendAt,
  };

  // Send #6 is blocked until 24h window resets
  const blockedMax = evaluateOtpSend(challenge, t4 + 10_000);
  assert.equal(blockedMax.allowed, false);
  assert.equal(blockedMax.limitReached, true);
  assert.equal(blockedMax.remainingOtps, 0);

  // Resets after 24h window expires
  const afterWindow = evaluateOtpSend(challenge, t0 + OTP_WINDOW_MS + 1000);
  assert.equal(afterWindow.allowed, true);
  assert.equal(afterWindow.sendCount, 1);
  assert.equal(afterWindow.remainingOtps, 4);
});

test('generates 6-digit OTP and verifies HMAC hash safely', () => {
  const otp = generateOtp();
  assert.match(otp, /^\d{6}$/);
  const hash = hashOtp('Aisha@Example.com', otp);
  assert.equal(verifyOtpHash('aisha@example.com', otp, hash), true);
  assert.equal(verifyOtpHash('aisha@example.com', '000000', hash), false);
});

test('canonicalizes Gmail dot/+ aliases and requires strong JWT_SECRET', () => {
  assert.equal(canonicalizeOtpEmail('U.Ser+promo@googlemail.com'), 'user@gmail.com');
  assert.equal(canonicalizeOtpEmail('user+tag@example.com'), 'user+tag@example.com');
  assert.doesNotThrow(() => assertSecurityConfig());

  const saved = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'short';
  assert.throws(() => assertSecurityConfig());
  process.env.JWT_SECRET = saved;
});
