import path from 'path';
import fs from 'fs';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { toNodeHandler } from 'better-auth/node';
import { env } from './server/config/env.ts';
import { docIdFilter, getDatabaseMode, getDb, isDbConfigured } from './server/db/mongo.ts';
import { getAuth } from './server/auth/auth.ts';
import { mapUserDoc, optionalAuth, verifyToken } from './server/middleware/auth.ts';
import { imageUpload, PUBLIC_UPLOADS_DIR, storeUploadedImage } from './server/middleware/upload.ts';
import { publicRouter } from './server/routes/public.ts';
import { buyerRouter } from './server/routes/buyer.ts';
import { sellerRouter } from './server/routes/seller.ts';
import { adminRouter } from './server/routes/admin.ts';
import { paymentsRouter, handleStripeWebhook } from './server/routes/payments.ts';
import { aiRouter } from './server/routes/ai.ts';

async function startServer() {
  const app = express();

  // Required behind Cloud Run / reverse proxies for secure cookies and rate-limiter IP accuracy
  app.set('trust proxy', 1);

  const allowedOrigins = new Set([
    env.appUrl,
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ]);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.has(origin) || origin.endsWith('.run.app')) {
          callback(null, true);
        } else {
          callback(new Error('CORS origin not permitted'));
        }
      },
      credentials: true,
    })
  );

  // Stripe Webhook MUST receive raw Buffer BEFORE express.json() parses the body
  app.post(
    '/api/payments/webhook',
    express.raw({ type: 'application/json' }),
    handleStripeWebhook
  );

  // Mount Better Auth handler BEFORE express.json() so it manages its own body stream cleanly
  app.all('/api/auth/*', async (req, res) => {
    try {
      const auth = await getAuth();
      const handler = toNodeHandler(auth);
      await handler(req, res);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Authentication service unavailable';
      res.status(503).json({
        error: message,
        code: isDbConfigured() ? 'AUTH_ERROR' : 'DB_NOT_CONFIGURED',
      });
    }
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  // Rate limit API endpoints to protect against abuse
  app.use(
    '/api',
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 400,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'Too many requests. Please slow down and try again shortly.' },
    })
  );

  // Health & session hydration endpoint (never exposes secrets)
  app.get('/api/me', optionalAuth, async (req, res) => {
    let needsAdminSetup = false;
    try {
      const db = await getDb();
      const activeAdmins = await db.collection('users').countDocuments({
        role: 'admin',
        isBlocked: { $ne: true },
      });
      needsAdminSetup = !env.adminEmail && activeAdmins === 0;
    } catch {
      needsAdminSetup = false;
    }

    res.json({
      user: req.user ?? null,
      capabilities: {
        databaseConfigured: isDbConfigured(),
        databaseMode: getDatabaseMode(),
        googleAuthEnabled: Boolean(env.googleClientId && env.googleClientSecret),
        stripeConfigured: Boolean(env.stripeSecretKey),
        paymentMode: env.stripeSecretKey ? 'stripe' : 'sandbox',
        aiConfigured: Boolean(env.geminiApiKey),
        needsAdminSetup,
      },
    });
  });

  // One-time initial Admin bootstrap — permanently disabled once any active Admin exists
  app.post('/api/bootstrap-admin', verifyToken, async (req, res) => {
    try {
      if (env.adminEmail) {
        res.status(403).json({ error: 'Admin role is pre-assigned via server environment configuration.' });
        return;
      }
      const db = await getDb();
      const activeAdmins = await db.collection('users').countDocuments({
        role: 'admin',
        isBlocked: { $ne: true },
      });
      if (activeAdmins > 0) {
        res.status(403).json({ error: 'An administrator account already exists for this marketplace.' });
        return;
      }

      const updated = await db.collection('users').findOneAndUpdate(
        docIdFilter(req.user!.id),
        { $set: { role: 'admin', updatedAt: new Date() } },
        { returnDocument: 'after' }
      );
      if (!updated) {
        res.status(404).json({ error: 'Account record not found.' });
        return;
      }
      res.json({ user: mapUserDoc(updated as unknown as Record<string, unknown>) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message || 'Unable to initialize administrator account.' });
    }
  });

  // Authenticated image upload endpoint (uses ImgBB if configured, otherwise local verified /uploads)
  app.post('/api/uploads/image', verifyToken, imageUpload.single('image'), async (req, res) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'Please select an image file to upload.' });
        return;
      }
      const url = await storeUploadedImage(req.file);
      res.status(201).json({ url });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message || 'Image upload failed' });
    }
  });

  // Feature API routers
  app.use('/api/public', publicRouter);
  app.use('/api/buyer', buyerRouter);
  app.use('/api/seller', sellerRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/ai', aiRouter);

  // Serve verified uploaded preview/profile images (NEVER private_storage)
  app.use('/uploads', express.static(PUBLIC_UPLOADS_DIR));

  // API 404 fallback
  app.use('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API route not found.', code: 'API_NOT_FOUND' });
  });

  // Mount Vite middleware in development or static dist in production
  const distDir = path.resolve(process.cwd(), 'dist');
  const isProd = env.isProduction && fs.existsSync(path.join(distDir, 'index.html'));

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Global error handler
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err.message || 'Unexpected server error.' });
  });

  app.listen(env.port, '0.0.0.0', () => {
    console.log(`PixelMart full-stack server running at http://0.0.0.0:${env.port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start PixelMart server:', err);
  process.exit(1);
});
