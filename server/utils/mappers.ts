import type { Response } from 'express';
import type { Db } from 'mongodb';
import { ZodError } from 'zod';
import { DbUnavailableError, docIdFilter } from '../db/mongo.ts';
import type {
  CategoryDTO,
  CouponDTO,
  OrderDTO,
  PaymentDTO,
  ProductDTO,
  ProductSellerSummary,
  ReviewDTO,
  SellerApplicationDTO,
} from '../../shared/types.ts';

export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

export function mapCategoryDoc(doc: Record<string, unknown>, productCount = 0): CategoryDTO {
  return {
    id: String(doc._id),
    name: String(doc.name ?? ''),
    slug: String(doc.slug ?? ''),
    description: String(doc.description ?? ''),
    iconName: String(doc.iconName ?? 'Layers'),
    productCount: Number(doc.productCount ?? productCount ?? 0),
  };
}

export function mapProductDoc(
  doc: Record<string, unknown>,
  seller?: ProductSellerSummary
): ProductDTO {
  const digitalFileRaw = doc.digitalFile as Record<string, unknown> | undefined;
  return {
    id: String(doc._id),
    sellerId: String(doc.sellerId ?? ''),
    seller,
    title: String(doc.title ?? ''),
    slug: String(doc.slug ?? ''),
    categorySlug: String(doc.categorySlug ?? ''),
    categoryName: String(doc.categoryName ?? doc.categorySlug ?? ''),
    shortDescription: String(doc.shortDescription ?? ''),
    fullDescription: String(doc.fullDescription ?? ''),
    thumbnailUrl: String(doc.thumbnailUrl ?? ''),
    previewImages: Array.isArray(doc.previewImages) ? doc.previewImages.map(String) : [],
    fileType: String(doc.fileType ?? 'ZIP'),
    fileSize: String(doc.fileSize ?? '—'),
    digitalFile: digitalFileRaw
      ? {
          originalName: String(digitalFileRaw.originalName ?? ''),
          fileType: String(digitalFileRaw.fileType ?? doc.fileType ?? 'ZIP'),
          fileSizeBytes: Number(digitalFileRaw.fileSizeBytes ?? 0),
          mimeType: String(digitalFileRaw.mimeType ?? 'application/octet-stream'),
        }
      : undefined,
    regularPrice: Number(doc.regularPrice ?? 0),
    discountPrice:
      doc.discountPrice !== null && doc.discountPrice !== undefined
        ? Number(doc.discountPrice)
        : null,
    effectivePrice: Number(doc.effectivePrice ?? doc.discountPrice ?? doc.regularPrice ?? 0),
    tags: Array.isArray(doc.tags) ? doc.tags.map(String) : [],
    status: (doc.status as ProductDTO['status']) ?? 'pending',
    rejectionReason: (doc.rejectionReason as string | null) ?? null,
    totalSales: Number(doc.totalSales ?? 0),
    averageRating: Number(Number(doc.averageRating ?? 0).toFixed(1)),
    reviewCount: Number(doc.reviewCount ?? 0),
    createdAt: doc.createdAt ? new Date(doc.createdAt as string | Date).toISOString() : new Date().toISOString(),
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt as string | Date).toISOString() : new Date().toISOString(),
  };
}

export function mapReviewDoc(doc: Record<string, unknown>): ReviewDTO {
  return {
    id: String(doc._id),
    productId: String(doc.productId ?? ''),
    productTitle: doc.productTitle ? String(doc.productTitle) : undefined,
    productSlug: doc.productSlug ? String(doc.productSlug) : undefined,
    productThumbnail: doc.productThumbnail ? String(doc.productThumbnail) : undefined,
    buyerId: String(doc.buyerId ?? ''),
    buyerName: String(doc.buyerName ?? 'Verified Buyer'),
    buyerImage: (doc.buyerImage as string | null) ?? null,
    orderId: doc.orderId ? String(doc.orderId) : undefined,
    rating: Number(doc.rating ?? 5),
    comment: String(doc.comment ?? ''),
    isRemoved: Boolean(doc.isRemoved),
    moderationReason: (doc.moderationReason as string | null) ?? null,
    createdAt: doc.createdAt ? new Date(doc.createdAt as string | Date).toISOString() : new Date().toISOString(),
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt as string | Date).toISOString() : new Date().toISOString(),
  };
}

export function mapSellerApplicationDoc(doc: Record<string, unknown>): SellerApplicationDTO {
  return {
    id: String(doc._id),
    userId: String(doc.userId ?? ''),
    userName: doc.userName ? String(doc.userName) : undefined,
    userEmail: doc.userEmail ? String(doc.userEmail) : undefined,
    userImage: (doc.userImage as string | null) ?? null,
    storeName: String(doc.storeName ?? ''),
    storeDescription: String(doc.storeDescription ?? ''),
    portfolioUrl: (doc.portfolioUrl as string | null) ?? null,
    specialties: Array.isArray(doc.specialties) ? doc.specialties.map(String) : [],
    experienceYears: doc.experienceYears !== undefined ? Number(doc.experienceYears) : undefined,
    status: (doc.status as SellerApplicationDTO['status']) ?? 'pending',
    adminNote: (doc.adminNote as string | null) ?? null,
    reviewedAt: doc.reviewedAt ? new Date(doc.reviewedAt as string | Date).toISOString() : null,
    createdAt: doc.createdAt ? new Date(doc.createdAt as string | Date).toISOString() : new Date().toISOString(),
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt as string | Date).toISOString() : new Date().toISOString(),
  };
}

export function mapOrderDoc(doc: Record<string, unknown>): OrderDTO {
  const rawItems = Array.isArray(doc.items) ? (doc.items as Record<string, unknown>[]) : [];
  return {
    id: String(doc._id),
    orderNumber: String(doc.orderNumber ?? ''),
    buyerId: String(doc.buyerId ?? ''),
    buyerName: doc.buyerName ? String(doc.buyerName) : undefined,
    buyerEmail: String(doc.buyerEmail ?? ''),
    items: rawItems.map((it) => ({
      productId: String(it.productId ?? ''),
      productSlug: it.productSlug ? String(it.productSlug) : undefined,
      sellerId: String(it.sellerId ?? ''),
      title: String(it.title ?? ''),
      thumbnailUrl: String(it.thumbnailUrl ?? ''),
      fileType: String(it.fileType ?? 'ZIP'),
      fileSize: String(it.fileSize ?? '—'),
      unitPrice: Number(it.unitPrice ?? 0),
      commissionAmount: Number(it.commissionAmount ?? 0),
      sellerNetAmount: Number(it.sellerNetAmount ?? 0),
      downloadedAt: it.downloadedAt ? new Date(it.downloadedAt as string | Date).toISOString() : null,
    })),
    couponCode: (doc.couponCode as string | null) ?? null,
    discountAmount: Number(doc.discountAmount ?? 0),
    subtotal: Number(doc.subtotal ?? 0),
    totalAmount: Number(doc.totalAmount ?? 0),
    paymentStatus: (doc.paymentStatus as OrderDTO['paymentStatus']) ?? 'pending',
    stripeSessionId: (doc.stripeSessionId as string | null) ?? null,
    transactionId: (doc.transactionId as string | null) ?? null,
    createdAt: doc.createdAt ? new Date(doc.createdAt as string | Date).toISOString() : new Date().toISOString(),
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt as string | Date).toISOString() : new Date().toISOString(),
  };
}

export function mapPaymentDoc(doc: Record<string, unknown>): PaymentDTO {
  return {
    id: String(doc._id),
    transactionId: String(doc.transactionId ?? ''),
    orderId: String(doc.orderId ?? ''),
    orderNumber: doc.orderNumber ? String(doc.orderNumber) : undefined,
    buyerId: String(doc.buyerId ?? ''),
    buyerName: doc.buyerName ? String(doc.buyerName) : undefined,
    buyerEmail: doc.buyerEmail ? String(doc.buyerEmail) : undefined,
    gateway: 'stripe',
    amount: Number(doc.amount ?? 0),
    currency: String(doc.currency ?? 'USD'),
    status: (doc.status as PaymentDTO['status']) ?? 'pending',
    validatedAt: doc.validatedAt ? new Date(doc.validatedAt as string | Date).toISOString() : null,
    createdAt: doc.createdAt ? new Date(doc.createdAt as string | Date).toISOString() : new Date().toISOString(),
  };
}

export function mapCouponDoc(doc: Record<string, unknown>): CouponDTO {
  return {
    id: String(doc._id),
    code: String(doc.code ?? ''),
    discountType: doc.discountType === 'fixed' ? 'fixed' : 'percent',
    discountValue: Number(doc.discountValue ?? 0),
    minOrderAmount: Number(doc.minOrderAmount ?? 0),
    maxUses: doc.maxUses !== null && doc.maxUses !== undefined ? Number(doc.maxUses) : null,
    usedCount: Number(doc.usedCount ?? 0),
    expiresAt: doc.expiresAt ? new Date(doc.expiresAt as string | Date).toISOString() : null,
    isActive: Boolean(doc.isActive),
    createdAt: doc.createdAt ? new Date(doc.createdAt as string | Date).toISOString() : new Date().toISOString(),
  };
}

export async function attachSellersToProducts(
  db: Db,
  productDocs: Record<string, unknown>[]
): Promise<ProductDTO[]> {
  if (productDocs.length === 0) return [];
  const sellerIds = [...new Set(productDocs.map((p) => String(p.sellerId)))];

  const users = await db
    .collection('users')
    .aggregate([
      { $addFields: { idStr: { $toString: '$_id' } } },
      { $match: { idStr: { $in: sellerIds } } },
      {
        $project: {
          idStr: 1,
          name: 1,
          image: 1,
          storeName: 1,
          storeBio: 1,
          isVerifiedSeller: 1,
        },
      },
    ])
    .toArray();

  const sellerMap = new Map<string, ProductSellerSummary>();
  for (const u of users) {
    sellerMap.set(String(u.idStr), {
      id: String(u.idStr),
      name: String(u.name ?? 'Creator'),
      image: (u.image as string | null) ?? null,
      storeName: (u.storeName as string | null) ?? null,
      storeBio: (u.storeBio as string | null) ?? null,
      isVerifiedSeller: Boolean(u.isVerifiedSeller),
    });
  }

  return productDocs.map((doc) =>
    mapProductDoc(doc, sellerMap.get(String(doc.sellerId)))
  );
}

/**
 * MongoDB Aggregation Pipeline to recalculate product averageRating & reviewCount
 */
export async function recalculateProductRating(db: Db, productId: string): Promise<void> {
  const stats = await db
    .collection('reviews')
    .aggregate([
      { $match: { productId, isRemoved: { $ne: true } } },
      {
        $group: {
          _id: '$productId',
          averageRating: { $avg: '$rating' },
          reviewCount: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const avg = stats[0]?.averageRating ? Number(Number(stats[0].averageRating).toFixed(1)) : 0;
  const count = stats[0]?.reviewCount ? Number(stats[0].reviewCount) : 0;

  await db.collection('products').updateOne(docIdFilter(productId), {
    $set: {
      averageRating: avg,
      reviewCount: count,
      updatedAt: new Date(),
    },
  });
}

export function handleRouteError(res: Response, err: unknown, fallback = 'Internal server error'): void {
  if (err instanceof DbUnavailableError) {
    res.status(503).json({ error: err.message, code: err.code });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: err.issues[0]?.message || 'Validation failed',
      code: 'VALIDATION_ERROR',
      issues: err.issues,
    });
    return;
  }
  const message = err instanceof Error ? err.message : fallback;
  res.status(500).json({ error: message || fallback, code: 'SERVER_ERROR' });
}
