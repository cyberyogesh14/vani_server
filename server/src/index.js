import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import mongoose from 'mongoose';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env'), override: true });

import { connectDB } from './config/db.js';
import { seedIfEmpty } from './seed/seedData.js';
import { assertSecurityConfig } from './utils/otpPolicy.js';
import { apiRateLimit, authRateLimit } from './middleware/rateLimit.js';
import authRoutes from './routes/auth.js';
import customerAuthRoutes from './routes/customerAuth.js';
import phoneAuthRoutes from './routes/phoneAuth.js';
import checkoutOtpRoutes from './routes/checkoutOtp.js';
import productsRoutes from './routes/products.js';
import ordersRoutes from './routes/orders.js';
import newsletterRoutes from './routes/newsletter.js';
import adminRoutes from './routes/admin.js';
import shippingRoutes from './routes/shipping.js';

export function createApp() {
  const app = express();

  const trustProxy = process.env.TRUST_PROXY?.trim();
  if (trustProxy && trustProxy !== 'false') {
    app.set('trust proxy', trustProxy === 'true' ? 1 : Number(trustProxy) || trustProxy);
  }
  app.disable('x-powered-by');

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: [
            "'self'",
            'https://accounts.google.com/gsi/client',
            'https://apis.google.com',
            'https://www.google.com/recaptcha/',
            'https://www.gstatic.com/recaptcha/',
            'https://www.googletagmanager.com',
          ],
          frameSrc: [
            "'self'",
            'https://accounts.google.com',
            'https://www.google.com/recaptcha/',
            'https://recaptcha.google.com/recaptcha/',
            'https://*.firebaseapp.com',
          ],
          connectSrc: [
            "'self'",
            'https://accounts.google.com',
            'https://ik.imagekit.io',
            'https://identitytoolkit.googleapis.com',
            'https://securetoken.googleapis.com',
            'https://www.googleapis.com',
            'https://www.google.com/recaptcha/',
            'https://firebaseinstallations.googleapis.com',
            'https://*.google-analytics.com',
            'https://*.analytics.google.com',
            'https://www.googletagmanager.com',
          ],
          imgSrc: [
            "'self'",
            'data:',
            'https://res.cloudinary.com',
            'https://lh3.googleusercontent.com',
            'https://ik.imagekit.io',
          ],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    })
  );
  app.use(compression({ threshold: 1024 }));
  const allowedOrigins = process.env.CLIENT_URL
    ? process.env.CLIENT_URL.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const isProd = process.env.NODE_ENV === 'production';
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (!isProd && allowedOrigins.length === 0) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        const err = new Error('Origin not allowed by CORS');
        err.status = 403;
        return callback(err);
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    const dbConnected = mongoose.connection.readyState === 1;
    return res.status(dbConnected ? 200 : 503).json({
      status: dbConnected ? 'ok' : 'degraded',
      store: 'Vani Garments',
      db: dbConnected ? 'connected' : 'disconnected',
      pid: process.pid,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api', apiRateLimit);
  app.use('/api/auth/customer', authRateLimit, customerAuthRoutes);
  app.use('/api/auth', authRateLimit, phoneAuthRoutes);
  app.use('/api/auth', authRateLimit, authRoutes);
  app.use('/api/checkout', authRateLimit, checkoutOtpRoutes);
  app.use('/api/products', productsRoutes);
  app.use('/api/orders', ordersRoutes);
  app.use('/api/newsletter', newsletterRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/shipping', shippingRoutes);

  const clientDist = path.resolve(__dirname, '../../client/dist');
  if (fs.existsSync(clientDist)) {
    app.use(
      '/assets',
      express.static(path.join(clientDist, 'assets'), {
        maxAge: '7d',
        immutable: true,
      })
    );
    app.use(
      express.static(clientDist, {
        maxAge: '1h',
      })
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  app.use((err, _req, res, _next) => {
    console.error('Unhandled server error:', err);
    return res.status(err.status || 500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  });

  return app;
}

export async function startServer({ seed = true } = {}) {
  assertSecurityConfig();
  const PORT = Number(process.env.PORT || 5000);
  const app = createApp();

  await connectDB(process.env.MONGO_URI);
  if (seed) {
    await seedIfEmpty();
  }
  console.log(`Vani Garments worker ${process.pid} connected to MongoDB.`);

  const server = app.listen(PORT, () => {
    console.log(`Vani Garments API worker ${process.pid} listening on http://localhost:${PORT}`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Stop the existing process on this port or set a different PORT.`);
    } else {
      console.error('Server listen error:', err.message);
    }
    process.exit(1);
  });

  // Tune HTTP timeouts for reverse proxies & bursty concurrent traffic
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Worker ${process.pid} received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      try {
        await mongoose.connection.close();
      } catch {
        // Ignore close errors during shutdown
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return server;
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
}