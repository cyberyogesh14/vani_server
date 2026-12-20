import mongoose from 'mongoose';
import RateLimitBucket from '../models/RateLimitBucket.js';

const MAX_BUCKETS = 20000;

/**
 * Creates a bounded in-memory sliding-window rate limiter middleware.
 */
export function createRateLimiter({
  windowMs = 60_000,
  max = 300,
  message = 'Too many requests, please try again shortly.',
} = {}) {
  const hits = new Map();

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (now >= entry.resetAt) {
        hits.delete(key);
      }
    }
  }, Math.min(windowMs, 60_000));
  cleanup.unref();

  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    let entry = hits.get(clientIp);

    if (!entry || now >= entry.resetAt) {
      if (!entry && hits.size >= MAX_BUCKETS) {
        const oldestKey = hits.keys().next().value;
        if (oldestKey !== undefined) hits.delete(oldestKey);
      }
      entry = { count: 1, resetAt: now + windowMs };
      hits.set(clientIp, entry);
    } else {
      entry.count += 1;
    }

    const remaining = Math.max(0, max - entry.count);
    const resetSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(resetSeconds));

    if (entry.count > max) {
      res.setHeader('Retry-After', String(resetSeconds));
      return res.status(429).json({
        error: message,
        retryAfterSeconds: resetSeconds,
      });
    }

    return next();
  };
}

/**
 * Creates a cluster-shared MongoDB-backed rate limiter (falls back to memory if DB disconnected).
 */
export function createSharedRateLimiter({
  prefix = 'rl',
  windowMs = 60_000,
  max = 30,
  message = 'Too many requests, please try again shortly.',
} = {}) {
  const memoryFallback = createRateLimiter({ windowMs, max, message });

  return async function sharedRateLimitMiddleware(req, res, next) {
    if (mongoose.connection.readyState !== 1) {
      return memoryFallback(req, res, next);
    }

    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const nowMs = Date.now();
    const windowBucket = Math.floor(nowMs / windowMs);
    const resetAt = new Date((windowBucket + 1) * windowMs);
    const key = `${prefix}:${clientIp}:${windowBucket}`;

    try {
      const doc = await RateLimitBucket.findOneAndUpdate(
        { key },
        { $inc: { count: 1 }, $setOnInsert: { key, resetAt } },
        { upsert: true, new: true }
      ).lean();

      const count = Number(doc?.count || 1);
      const remaining = Math.max(0, max - count);
      const resetSeconds = Math.max(1, Math.ceil((resetAt.getTime() - nowMs) / 1000));

      res.setHeader('RateLimit-Limit', String(max));
      res.setHeader('RateLimit-Remaining', String(remaining));
      res.setHeader('RateLimit-Reset', String(resetSeconds));

      if (count > max) {
        res.setHeader('Retry-After', String(resetSeconds));
        return res.status(429).json({
          error: message,
          retryAfterSeconds: resetSeconds,
        });
      }

      return next();
    } catch {
      return memoryFallback(req, res, next);
    }
  };
}

export const apiRateLimit = createRateLimiter({
  windowMs: 60_000,
  max: Number(process.env.API_RATE_LIMIT || 300),
  message: 'Too many requests from this IP. Please slow down.',
});

export const authRateLimit = createSharedRateLimiter({
  prefix: 'auth',
  windowMs: 60_000,
  max: Number(process.env.AUTH_RATE_LIMIT || 30),
  message: 'Too many authentication attempts. Please wait a minute and try again.',
});

export const firebaseAuthRateLimit = createSharedRateLimiter({
  prefix: 'fb_auth',
  windowMs: 60_000,
  max: Number(process.env.FIREBASE_AUTH_RATE_LIMIT || 15),
  message: 'Too many phone verification attempts. Please wait a minute and try again.',
});

export const orderRateLimit = createSharedRateLimiter({
  prefix: 'order',
  windowMs: 60_000,
  max: Number(process.env.ORDER_RATE_LIMIT || 25),
  message: 'Too many order requests from this IP. Please wait a moment.',
});

export const newsletterRateLimit = createSharedRateLimiter({
  prefix: 'newsletter',
  windowMs: 15 * 60_000,
  max: Number(process.env.NEWSLETTER_RATE_LIMIT || 10),
  message: 'Too many newsletter requests from this IP. Please try again later.',
});
