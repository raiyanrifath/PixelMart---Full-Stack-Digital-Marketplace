import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { PRIVATE_PRODUCTS_DIR } from '../db/mongo.ts';
import { env } from '../config/env.ts';

export const PUBLIC_UPLOADS_DIR = path.resolve(process.cwd(), 'public', 'uploads');

fs.mkdirSync(PRIVATE_PRODUCTS_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_UPLOADS_DIR, { recursive: true });

const ALLOWED_DIGITAL_EXTENSIONS = new Set([
  '.zip',
  '.fig',
  '.pdf',
  '.sketch',
  '.json',
  '.svg',
  '.tsx',
  '.ts',
  '.js',
  '.css',
  '.woff2',
  '.otf',
  '.ttf',
  '.blend',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.txt',
  '.md',
]);

const ALLOWED_IMAGE_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export function resolvePrivateFilePath(storageKey: string): string {
  const safeBaseName = path.basename(storageKey);
  const resolved = path.resolve(PRIVATE_PRODUCTS_DIR, safeBaseName);
  if (!resolved.startsWith(PRIVATE_PRODUCTS_DIR + path.sep)) {
    throw new Error('Invalid private file path');
  }
  return resolved;
}

export const digitalAssetUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(PRIVATE_PRODUCTS_DIR, { recursive: true });
      cb(null, PRIVATE_PRODUCTS_DIR);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      const uniqueKey = `${Date.now()}-${crypto.randomBytes(12).toString('hex')}${ext}`;
      cb(null, uniqueKey);
    },
  }),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50 MB max
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_DIGITAL_EXTENSIONS.has(ext)) {
      cb(new Error(`Unsupported digital asset file type (${ext}).`));
      return;
    }
    cb(null, true);
  },
});

export const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB max
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_IMAGE_MIME.has(file.mimetype)) {
      cb(new Error('Only PNG, JPEG, WebP, or GIF images are allowed.'));
      return;
    }
    cb(null, true);
  },
});

export async function storeUploadedImage(file: Express.Multer.File): Promise<string> {
  // Prefer ImgBB when IMGBB_API_KEY is configured
  if (env.imgbbApiKey) {
    try {
      const form = new URLSearchParams();
      form.append('key', env.imgbbApiKey);
      form.append('image', file.buffer.toString('base64'));
      const res = await fetch('https://api.imgbb.com/1/upload', {
        method: 'POST',
        body: form,
      });
      if (res.ok) {
        const json = (await res.json()) as { data?: { url?: string } };
        if (json.data?.url) {
          return json.data.url;
        }
      }
    } catch {
      // Fall through to local verified upload folder
    }
  }

  fs.mkdirSync(PUBLIC_UPLOADS_DIR, { recursive: true });
  const extMap: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
  };
  const ext = extMap[file.mimetype] || '.png';
  const filename = `${Date.now()}-${crypto.randomBytes(10).toString('hex')}${ext}`;
  const targetPath = path.resolve(PUBLIC_UPLOADS_DIR, filename);
  if (!targetPath.startsWith(PUBLIC_UPLOADS_DIR + path.sep)) {
    throw new Error('Invalid upload target');
  }
  fs.writeFileSync(targetPath, file.buffer);
  return `/uploads/${filename}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
