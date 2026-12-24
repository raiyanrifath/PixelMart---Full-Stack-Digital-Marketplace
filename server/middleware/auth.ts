import type { Request, Response, NextFunction } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import { getAuth } from '../auth/auth.ts';
import { DbUnavailableError, getDb, userIdFilter } from '../db/mongo.ts';
import type { UserProfile, UserRole } from '../../shared/types.ts';

declare global {
  namespace Express {
    interface Request {
      user?: UserProfile;
    }
  }
}

export function mapUserDoc(doc: Record<string, unknown>): UserProfile {
  return {
    id: String(doc._id ?? doc.id),
    name: String(doc.name ?? 'PixelMart User'),
    email: String(doc.email ?? ''),
    image: (doc.image as string | null) ?? null,
    role: (['buyer', 'seller', 'admin'].includes(String(doc.role))
      ? String(doc.role)
      : 'buyer') as UserRole,
    isBlocked: Boolean(doc.isBlocked),
    isVerifiedSeller: Boolean(doc.isVerifiedSeller),
    storeName: (doc.storeName as string | null) ?? null,
    storeBio: (doc.storeBio as string | null) ?? null,
    wishlist: Array.isArray(doc.wishlist) ? doc.wishlist.map(String) : [],
    createdAt: doc.createdAt ? new Date(doc.createdAt as string | Date).toISOString() : new Date().toISOString(),
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt as string | Date).toISOString() : undefined,
  };
}

async function resolveSessionUser(req: Request): Promise<{ user: UserProfile | null; errorCode?: string }> {
  const auth = await getAuth();
  const sessionResult = await auth.api.getSession({
    headers: fromNodeHeaders(req.headers),
  });

  if (!sessionResult || !sessionResult.user || !sessionResult.session) {
    return { user: null, errorCode: 'SESSION_MISSING' };
  }

  if (sessionResult.session.expiresAt && new Date(sessionResult.session.expiresAt).getTime() <= Date.now()) {
    return { user: null, errorCode: 'SESSION_EXPIRED' };
  }

  const db = await getDb();
  const dbUser = await db.collection('users').findOne(userIdFilter(sessionResult.user.id));

  if (!dbUser) {
    return { user: null, errorCode: 'USER_NOT_FOUND' };
  }

  return { user: mapUserDoc(dbUser as unknown as Record<string, unknown>) };
}

/**
 * Verifies Better Auth session/token on the Express backend and loads the authoritative
 * user record from MongoDB. Never trusts client-provided user IDs or roles.
 */
export async function verifyToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { user, errorCode } = await resolveSessionUser(req);
    if (!user) {
      res.status(401).json({
        error:
          errorCode === 'SESSION_EXPIRED'
            ? 'Your session has expired. Please sign in again.'
            : 'Authentication required. Please sign in to continue.',
        code: errorCode || 'UNAUTHORIZED',
      });
      return;
    }

    if (user.isBlocked) {
      res.status(403).json({
        error: 'Your account has been suspended by an administrator.',
        code: 'ACCOUNT_BLOCKED',
      });
      return;
    }

    req.user = user;
    next();
  } catch (err) {
    if (err instanceof DbUnavailableError) {
      res.status(503).json({ error: err.message, code: err.code });
      return;
    }
    res.status(401).json({ error: 'Invalid or expired authentication session.', code: 'INVALID_SESSION' });
  }
}

export async function optionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const { user } = await resolveSessionUser(req);
    if (user && !user.isBlocked) {
      req.user = user;
    }
  } catch {
    // Guest request proceeds cleanly
  }
  next();
}

export function verifyBuyer(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHORIZED' });
    return;
  }
  if (!['buyer', 'seller', 'admin'].includes(req.user.role)) {
    res.status(403).json({ error: 'Buyer access required.', code: 'FORBIDDEN' });
    return;
  }
  next();
}

export function verifySeller(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHORIZED' });
    return;
  }
  if (req.user.role !== 'seller') {
    res.status(403).json({
      error: 'Approved Seller privileges are required to access this resource.',
      code: 'SELLER_REQUIRED',
    });
    return;
  }
  next();
}

export function verifyAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHORIZED' });
    return;
  }
  if (req.user.role !== 'admin') {
    res.status(403).json({
      error: 'Administrator privileges are required to access this resource.',
      code: 'ADMIN_REQUIRED',
    });
    return;
  }
  next();
}
