import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

function getOrCreateLocalAuthSecret(): string {
  try {
    const dir = path.resolve(process.cwd(), 'private_storage');
    const secretFile = path.join(dir, '.auth_secret');
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    fs.mkdirSync(dir, { recursive: true });
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
}

export const env = {
  port: Number(process.env.PORT) || 3000,
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  appUrl: (process.env.APP_URL || process.env.BETTER_AUTH_URL || 'http://localhost:3000').replace(/\/+$/, ''),
  mongodbUri: process.env.MONGODB_URI?.trim() || '',
  mongodbDbName: process.env.MONGODB_DB_NAME?.trim() || 'pixelmart',
  betterAuthSecret: process.env.BETTER_AUTH_SECRET?.trim() || getOrCreateLocalAuthSecret(),
  adminEmail: process.env.ADMIN_EMAIL?.trim().toLowerCase() || '',
  googleClientId: process.env.GOOGLE_CLIENT_ID?.trim() || '',
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() || '',
  stripeSecretKey: process.env.STRIPE_SECRET_KEY?.trim() || '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET?.trim() || '',
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() || '',
  imgbbApiKey: process.env.IMGBB_API_KEY?.trim() || '',
};

export function isHttpsUrl(url: string): boolean {
  return url.startsWith('https://');
}
