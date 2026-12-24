import fs from 'fs';
import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { getDb, docIdFilter, userIdFilter } from '../db/mongo.ts';
import { verifyToken, verifyBuyer, mapUserDoc } from '../middleware/auth.ts';
import { resolvePrivateFilePath } from '../middleware/upload.ts';
import {
  attachSellersToProducts,
  handleRouteError,
  mapOrderDoc,
  mapReviewDoc,
  mapSellerApplicationDoc,
  recalculateProductRating,
} from '../utils/mappers.ts';
import { reviewSchema, sellerApplicationSchema } from '../../shared/types.ts';

export const buyerRouter = Router();

buyerRouter.use(verifyToken, verifyBuyer);

/**
 * GET /api/buyer/overview
 * MongoDB Aggregation Pipeline computing buyer KPIs, recent purchases, and downloads.
 */
buyerRouter.get('/overview', async (req, res) => {
  try {
    const db = await getDb();
    const buyerId = req.user!.id;

    const [orderAgg, totalReviews, recentOrdersDocs, recentDownloadsAgg] = await Promise.all([
      db
        .collection('orders')
        .aggregate([
          { $match: { buyerId, paymentStatus: 'paid' } },
          {
            $group: {
              _id: null,
              totalPurchases: { $sum: 1 },
              totalSpent: { $sum: '$totalAmount' },
              downloadableProducts: { $sum: { $size: '$items' } },
            },
          },
        ])
        .toArray(),
      db.collection('reviews').countDocuments({ buyerId, isRemoved: { $ne: true } }),
      db
        .collection('orders')
        .find({ buyerId, paymentStatus: 'paid' })
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),
      db
        .collection('orders')
        .aggregate([
          { $match: { buyerId, paymentStatus: 'paid' } },
          { $unwind: '$items' },
          { $match: { 'items.downloadedAt': { $ne: null } } },
          { $sort: { 'items.downloadedAt': -1 } },
          { $limit: 5 },
          {
            $project: {
              orderNumber: 1,
              productId: '$items.productId',
              productSlug: '$items.productSlug',
              title: '$items.title',
              thumbnailUrl: '$items.thumbnailUrl',
              fileType: '$items.fileType',
              fileSize: '$items.fileSize',
              downloadedAt: '$items.downloadedAt',
            },
          },
        ])
        .toArray(),
    ]);

    const summary = orderAgg[0] ?? { totalPurchases: 0, totalSpent: 0, downloadableProducts: 0 };

    res.json({
      stats: {
        totalPurchases: Number(summary.totalPurchases ?? 0),
        totalSpent: Number(Number(summary.totalSpent ?? 0).toFixed(2)),
        downloadableProducts: Number(summary.downloadableProducts ?? 0),
        totalReviews,
        wishlistCount: req.user?.wishlist?.length ?? 0,
      },
      recentPurchases: recentOrdersDocs.map((o) => mapOrderDoc(o as unknown as Record<string, unknown>)),
      recentDownloads: recentDownloadsAgg.map((d) => ({
        orderNumber: String(d.orderNumber),
        productId: String(d.productId),
        productSlug: d.productSlug ? String(d.productSlug) : undefined,
        title: String(d.title),
        thumbnailUrl: String(d.thumbnailUrl),
        fileType: String(d.fileType),
        fileSize: String(d.fileSize),
        downloadedAt: new Date(d.downloadedAt as string | Date).toISOString(),
      })),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load buyer overview');
  }
});

/**
 * GET /api/buyer/purchases
 * Paginated buyer orders with full transaction details.
 */
buyerRouter.get('/purchases', async (req, res) => {
  try {
    const db = await getDb();
    const buyerId = req.user!.id;
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(20, Math.max(1, Number(req.query.pageSize) || 8));

    const filter = { buyerId };
    const [totalCount, docs] = await Promise.all([
      db.collection('orders').countDocuments(filter),
      db
        .collection('orders')
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
    ]);

    res.json({
      items: docs.map((d) => mapOrderDoc(d as unknown as Record<string, unknown>)),
      totalCount,
      currentPage: page,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      pageSize,
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to fetch purchases');
  }
});

/**
 * GET /api/buyer/downloads/:productId
 * Private authorized digital product download endpoint.
 * Strictly validates that the authenticated buyer has a PAID order containing this product.
 */
buyerRouter.get('/downloads/:productId', async (req, res) => {
  try {
    const db = await getDb();
    const buyerId = req.user!.id;
    const { productId } = req.params;

    const paidOrder = await db.collection('orders').findOne({
      buyerId,
      paymentStatus: 'paid',
      'items.productId': productId,
    });

    if (!paidOrder) {
      res.status(403).json({
        error: 'Download denied. You must complete a verified purchase for this product first.',
        code: 'PURCHASE_REQUIRED',
      });
      return;
    }

    const productDoc = await db.collection('products').findOne(docIdFilter(productId));
    if (!productDoc || !productDoc.digitalFile?.storageKey) {
      res.status(404).json({ error: 'Digital product archive is unavailable.', code: 'FILE_MISSING' });
      return;
    }

    const filePath = resolvePrivateFilePath(String(productDoc.digitalFile.storageKey));
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Digital file could not be located in private storage.', code: 'FILE_NOT_FOUND' });
      return;
    }

    // Record download timestamp on the matching order item
    await db.collection('orders').updateOne(
      { _id: paidOrder._id, 'items.productId': productId },
      { $set: { 'items.$.downloadedAt': new Date(), updatedAt: new Date() } }
    );

    const downloadName = String(productDoc.digitalFile.originalName || `${productDoc.slug}.zip`).replace(/["\r\n]/g, '');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.setHeader('Content-Type', String(productDoc.digitalFile.mimeType || 'application/octet-stream'));
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    handleRouteError(res, err, 'Failed to stream digital download');
  }
});

/**
 * GET /api/buyer/reviews
 */
buyerRouter.get('/reviews', async (req, res) => {
  try {
    const db = await getDb();
    const buyerId = req.user!.id;

    const reviewsRaw = await db
      .collection('reviews')
      .aggregate([
        { $match: { buyerId, isRemoved: { $ne: true } } },
        { $sort: { createdAt: -1 } },
        {
          $lookup: {
            from: 'products',
            let: { pid: '$productId' },
            pipeline: [
              { $addFields: { idStr: { $toString: '$_id' } } },
              { $match: { $expr: { $eq: ['$idStr', '$$pid'] } } },
              { $project: { title: 1, slug: 1, thumbnailUrl: 1 } },
            ],
            as: 'productDoc',
          },
        },
        {
          $addFields: {
            productTitle: { $arrayElemAt: ['$productDoc.title', 0] },
            productSlug: { $arrayElemAt: ['$productDoc.slug', 0] },
            productThumbnail: { $arrayElemAt: ['$productDoc.thumbnailUrl', 0] },
          },
        },
        { $project: { productDoc: 0 } },
      ])
      .toArray();

    res.json({
      reviews: reviewsRaw.map((r) => mapReviewDoc(r as unknown as Record<string, unknown>)),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load your reviews');
  }
});

/**
 * POST /api/buyer/reviews/:productId
 * Only verified purchasers can review; sellers cannot review their own products.
 */
buyerRouter.post('/reviews/:productId', async (req, res) => {
  try {
    const parsed = reviewSchema.parse(req.body);
    const db = await getDb();
    const buyerId = req.user!.id;
    const { productId } = req.params;

    const productDoc = await db.collection('products').findOne(docIdFilter(productId));
    if (!productDoc) {
      res.status(404).json({ error: 'Product not found.', code: 'NOT_FOUND' });
      return;
    }

    if (String(productDoc.sellerId) === buyerId) {
      res.status(403).json({
        error: 'Sellers cannot review their own products.',
        code: 'SELF_REVIEW_FORBIDDEN',
      });
      return;
    }

    const paidOrder = await db.collection('orders').findOne({
      buyerId,
      paymentStatus: 'paid',
      'items.productId': String(productDoc._id),
    });

    if (!paidOrder) {
      res.status(403).json({
        error: 'Only verified purchasers can review this product.',
        code: 'PURCHASE_REQUIRED',
      });
      return;
    }

    const existing = await db.collection('reviews').findOne({
      productId: String(productDoc._id),
      buyerId,
    });
    if (existing) {
      res.status(409).json({
        error: 'You have already reviewed this product. Edit your existing review instead.',
        code: 'DUPLICATE_REVIEW',
      });
      return;
    }

    const now = new Date();
    const doc = {
      _id: new ObjectId(),
      productId: String(productDoc._id),
      buyerId,
      buyerName: req.user!.name,
      buyerImage: req.user!.image ?? null,
      orderId: String(paidOrder._id),
      rating: parsed.rating,
      comment: parsed.comment,
      isRemoved: false,
      moderationReason: null,
      moderatedBy: null,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection('reviews').insertOne(doc);
    await recalculateProductRating(db, String(productDoc._id));

    res.status(201).json({ review: mapReviewDoc(doc as unknown as Record<string, unknown>) });
  } catch (err) {
    handleRouteError(res, err, 'Failed to submit review');
  }
});

/**
 * PATCH /api/buyer/reviews/:reviewId
 */
buyerRouter.patch('/reviews/:reviewId', async (req, res) => {
  try {
    const parsed = reviewSchema.parse(req.body);
    const db = await getDb();
    const review = await db.collection('reviews').findOne(docIdFilter(req.params.reviewId));

    if (!review || review.isRemoved) {
      res.status(404).json({ error: 'Review not found.', code: 'NOT_FOUND' });
      return;
    }
    if (String(review.buyerId) !== req.user!.id) {
      res.status(403).json({ error: 'You can only update your own reviews.', code: 'FORBIDDEN' });
      return;
    }

    const updated = await db.collection('reviews').findOneAndUpdate(
      { _id: review._id },
      { $set: { rating: parsed.rating, comment: parsed.comment, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );
    await recalculateProductRating(db, String(review.productId));

    res.json({ review: mapReviewDoc(updated as unknown as Record<string, unknown>) });
  } catch (err) {
    handleRouteError(res, err, 'Failed to update review');
  }
});

/**
 * DELETE /api/buyer/reviews/:reviewId
 */
buyerRouter.delete('/reviews/:reviewId', async (req, res) => {
  try {
    const db = await getDb();
    const review = await db.collection('reviews').findOne(docIdFilter(req.params.reviewId));

    if (!review) {
      res.status(404).json({ error: 'Review not found.', code: 'NOT_FOUND' });
      return;
    }
    if (String(review.buyerId) !== req.user!.id) {
      res.status(403).json({ error: 'You can only delete your own reviews.', code: 'FORBIDDEN' });
      return;
    }

    await db.collection('reviews').deleteOne({ _id: review._id });
    await recalculateProductRating(db, String(review.productId));

    res.json({ message: 'Review deleted.' });
  } catch (err) {
    handleRouteError(res, err, 'Failed to delete review');
  }
});

/**
 * GET /api/buyer/wishlist
 */
buyerRouter.get('/wishlist', async (req, res) => {
  try {
    const db = await getDb();
    const ids = req.user!.wishlist ?? [];
    if (ids.length === 0) {
      res.json({ products: [] });
      return;
    }

    const oids = ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
    const docs = await db
      .collection('products')
      .find({ _id: { $in: oids }, status: 'approved' })
      .toArray();

    const products = await attachSellersToProducts(db, docs as unknown as Record<string, unknown>[]);
    res.json({ products });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load wishlist');
  }
});

/**
 * POST /api/buyer/wishlist/:productId
 * Toggle product in user's wishlist
 */
buyerRouter.post('/wishlist/:productId', async (req, res) => {
  try {
    const db = await getDb();
    const { productId } = req.params;
    const product = await db.collection('products').findOne(docIdFilter(productId));
    if (!product || product.status !== 'approved') {
      res.status(404).json({ error: 'Product not found.', code: 'NOT_FOUND' });
      return;
    }

    const canonicalPid = String(product._id);
    const current = new Set(req.user!.wishlist ?? []);
    let saved = false;
    if (current.has(canonicalPid)) {
      current.delete(canonicalPid);
      saved = false;
    } else {
      current.add(canonicalPid);
      saved = true;
    }

    const nextWishlist = [...current];
    await db.collection('users').updateOne(userIdFilter(req.user!.id), {
      $set: { wishlist: nextWishlist, updatedAt: new Date() },
    });

    res.json({ saved, wishlist: nextWishlist });
  } catch (err) {
    handleRouteError(res, err, 'Failed to update wishlist');
  }
});

/**
 * PATCH /api/buyer/profile
 * Strictly allowlisted fields only — users can NEVER alter role or isBlocked.
 */
const profileUpdateSchema = z.object({
  name: z.string().trim().min(2).max(80),
  image: z
    .string()
    .trim()
    .optional()
    .nullable()
    .refine(
      (val) => !val || val.startsWith('https://') || val.startsWith('http://') || val.startsWith('/'),
      'Image URL must be valid'
    ),
});

buyerRouter.patch('/profile', async (req, res) => {
  try {
    const parsed = profileUpdateSchema.parse(req.body);
    const db = await getDb();

    const updated = await db.collection('users').findOneAndUpdate(
      userIdFilter(req.user!.id),
      {
        $set: {
          name: parsed.name,
          image: parsed.image || null,
          updatedAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    res.json({ user: mapUserDoc(updated as unknown as Record<string, unknown>) });
  } catch (err) {
    handleRouteError(res, err, 'Failed to update profile');
  }
});

/**
 * GET /api/buyer/seller-application
 */
buyerRouter.get('/seller-application', async (req, res) => {
  try {
    const db = await getDb();
    const doc = await db
      .collection('sellerApplications')
      .findOne({ userId: req.user!.id }, { sort: { createdAt: -1 } });

    res.json({
      application: doc ? mapSellerApplicationDoc(doc as unknown as Record<string, unknown>) : null,
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load seller application');
  }
});

/**
 * POST /api/buyer/seller-application
 */
buyerRouter.post('/seller-application', async (req, res) => {
  try {
    if (req.user!.role === 'seller') {
      res.status(400).json({ error: 'You already have an approved Seller account.' });
      return;
    }
    if (req.user!.role === 'admin') {
      res.status(400).json({ error: 'Admin accounts cannot submit seller applications.' });
      return;
    }

    const parsed = sellerApplicationSchema.parse(req.body);
    const db = await getDb();

    const existingPending = await db.collection('sellerApplications').findOne({
      userId: req.user!.id,
      status: 'pending',
    });

    if (existingPending) {
      res.status(409).json({
        error: 'You already have a pending seller application under review.',
        code: 'APPLICATION_PENDING',
      });
      return;
    }

    const now = new Date();
    const doc = {
      _id: new ObjectId(),
      userId: req.user!.id,
      userName: req.user!.name,
      userEmail: req.user!.email,
      userImage: req.user!.image ?? null,
      storeName: parsed.storeName,
      storeDescription: parsed.storeDescription,
      portfolioUrl: parsed.portfolioUrl || null,
      specialties: parsed.specialties,
      experienceYears: parsed.experienceYears ?? 0,
      status: 'pending',
      adminNote: null,
      reviewedBy: null,
      reviewedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection('sellerApplications').insertOne(doc);
    res.status(201).json({
      application: mapSellerApplicationDoc(doc as unknown as Record<string, unknown>),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to submit seller application');
  }
});
