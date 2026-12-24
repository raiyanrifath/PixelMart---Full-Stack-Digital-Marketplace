import fs from 'fs';
import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { getDb, docIdFilter, userIdFilter } from '../db/mongo.ts';
import { verifyToken, verifySeller, mapUserDoc } from '../middleware/auth.ts';
import { digitalAssetUpload, formatBytes, resolvePrivateFilePath } from '../middleware/upload.ts';
import {
  handleRouteError,
  mapProductDoc,
  mapReviewDoc,
  slugify,
} from '../utils/mappers.ts';
import { productFormSchema } from '../../shared/types.ts';

export const sellerRouter = Router();

sellerRouter.use(verifyToken, verifySeller);

/**
 * GET /api/seller/overview
 * MongoDB Aggregation Pipelines for Seller KPIs, Monthly Sales & Earnings Charts (90% net),
 * and Best-Selling Products — calculated strictly from PAID orders.
 */
sellerRouter.get('/overview', async (req, res) => {
  try {
    const db = await getDb();
    const sellerId = req.user!.id;

    const [productStatsAgg, salesAgg, monthlyAgg, bestSellingDocs] = await Promise.all([
      db
        .collection('products')
        .aggregate([
          { $match: { sellerId } },
          {
            $group: {
              _id: '$status',
              count: { $sum: 1 },
              avgRating: { $avg: '$averageRating' },
            },
          },
        ])
        .toArray(),
      db
        .collection('orders')
        .aggregate([
          { $match: { paymentStatus: 'paid', 'items.sellerId': sellerId } },
          { $unwind: '$items' },
          { $match: { 'items.sellerId': sellerId } },
          {
            $group: {
              _id: null,
              totalSales: { $sum: 1 },
              grossRevenue: { $sum: '$items.unitPrice' },
              platformCommission: { $sum: '$items.commissionAmount' },
              estimatedEarnings: { $sum: '$items.sellerNetAmount' },
            },
          },
        ])
        .toArray(),
      db
        .collection('orders')
        .aggregate([
          { $match: { paymentStatus: 'paid', 'items.sellerId': sellerId } },
          { $unwind: '$items' },
          { $match: { 'items.sellerId': sellerId } },
          {
            $group: {
              _id: {
                year: { $year: '$createdAt' },
                month: { $month: '$createdAt' },
              },
              sales: { $sum: 1 },
              gross: { $sum: '$items.unitPrice' },
              earnings: { $sum: '$items.sellerNetAmount' },
            },
          },
          { $sort: { '_id.year': 1, '_id.month': 1 } },
          { $limit: 12 },
        ])
        .toArray(),
      db
        .collection('products')
        .find({ sellerId })
        .sort({ totalSales: -1, averageRating: -1 })
        .limit(5)
        .toArray(),
    ]);

    const statusCounts: Record<string, number> = {
      approved: 0,
      pending: 0,
      rejected: 0,
      archived: 0,
    };
    let totalProducts = 0;
    for (const row of productStatsAgg) {
      statusCounts[String(row._id)] = Number(row.count);
      totalProducts += Number(row.count);
    }

    const ratedAgg = await db
      .collection('products')
      .aggregate([
        { $match: { sellerId, reviewCount: { $gt: 0 } } },
        { $group: { _id: null, avg: { $avg: '$averageRating' } } },
      ])
      .toArray();

    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthlySeries = monthlyAgg.map((m) => ({
      month: `${monthNames[(Number(m._id.month) - 1) % 12]} ${m._id.year}`,
      sales: Number(m.sales ?? 0),
      gross: Number(Number(m.gross ?? 0).toFixed(2)),
      earnings: Number(Number(m.earnings ?? 0).toFixed(2)),
    }));

    const salesSummary = salesAgg[0] ?? {
      totalSales: 0,
      grossRevenue: 0,
      platformCommission: 0,
      estimatedEarnings: 0,
    };

    res.json({
      stats: {
        totalProducts,
        approvedProducts: statusCounts.approved,
        pendingProducts: statusCounts.pending,
        rejectedProducts: statusCounts.rejected,
        archivedProducts: statusCounts.archived,
        totalSales: Number(salesSummary.totalSales ?? 0),
        grossRevenue: Number(Number(salesSummary.grossRevenue ?? 0).toFixed(2)),
        platformCommission: Number(Number(salesSummary.platformCommission ?? 0).toFixed(2)),
        estimatedEarnings: Number(Number(salesSummary.estimatedEarnings ?? 0).toFixed(2)),
        averageRating: Number(Number(ratedAgg[0]?.avg ?? 0).toFixed(1)),
      },
      monthlyChart: monthlySeries,
      bestSellingProducts: bestSellingDocs.map((p) => mapProductDoc(p as unknown as Record<string, unknown>)),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load seller overview');
  }
});

/**
 * GET /api/seller/products
 */
sellerRouter.get('/products', async (req, res) => {
  try {
    const db = await getDb();
    const sellerId = req.user!.id;
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(24, Math.max(1, Number(req.query.pageSize) || 10));

    const filter: Record<string, unknown> = { sellerId };
    if (status !== 'all') {
      filter.status = status;
    }

    const [totalCount, docs] = await Promise.all([
      db.collection('products').countDocuments(filter),
      db
        .collection('products')
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
    ]);

    res.json({
      items: docs.map((d) => mapProductDoc(d as unknown as Record<string, unknown>)),
      totalCount,
      currentPage: page,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      pageSize,
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to fetch seller products');
  }
});

/**
 * POST /api/seller/products
 * Accepts multipart/form-data with a private `digitalFile` upload.
 * New products always start in `pending` status for admin moderation.
 */
sellerRouter.post('/products', digitalAssetUpload.single('digitalFile'), async (req, res) => {
  try {
    const db = await getDb();
    const body = { ...req.body };
    if (typeof body.tags === 'string') {
      try {
        body.tags = JSON.parse(body.tags);
      } catch {
        body.tags = body.tags.split(',').map((t: string) => t.trim()).filter(Boolean);
      }
    }
    if (typeof body.previewImages === 'string') {
      try {
        body.previewImages = JSON.parse(body.previewImages);
      } catch {
        body.previewImages = body.previewImages.split(',').map((t: string) => t.trim()).filter(Boolean);
      }
    }

    if (!req.file) {
      res.status(400).json({ error: 'Please upload the digital product file (ZIP, Figma, PDF, etc.).' });
      return;
    }

    if (!body.fileSize) {
      body.fileSize = formatBytes(req.file.size);
    }

    const parsed = productFormSchema.parse(body);

    const categoryDoc = await db.collection('categories').findOne({ slug: parsed.categorySlug });
    if (!categoryDoc) {
      res.status(400).json({ error: 'Selected category does not exist.' });
      return;
    }

    let slug = slugify(parsed.title);
    const slugExists = await db.collection('products').findOne({ slug });
    if (slugExists) {
      slug = `${slug}-${Date.now().toString(36)}`;
    }

    const now = new Date();
    const effectivePrice = parsed.discountPrice ?? parsed.regularPrice;

    const productDoc = {
      _id: new ObjectId(),
      sellerId: req.user!.id,
      title: parsed.title,
      slug,
      categorySlug: parsed.categorySlug,
      categoryName: String(categoryDoc.name),
      shortDescription: parsed.shortDescription,
      fullDescription: parsed.fullDescription,
      thumbnailUrl: parsed.thumbnailUrl,
      previewImages: parsed.previewImages.length > 0 ? parsed.previewImages : [parsed.thumbnailUrl],
      fileType: parsed.fileType.toUpperCase(),
      fileSize: parsed.fileSize,
      digitalFile: {
        storageKey: req.file.filename,
        originalName: req.file.originalname,
        fileType: parsed.fileType.toUpperCase(),
        fileSizeBytes: req.file.size,
        mimeType: req.file.mimetype || 'application/octet-stream',
      },
      regularPrice: parsed.regularPrice,
      discountPrice: parsed.discountPrice,
      effectivePrice,
      tags: parsed.tags.map((t) => t.toLowerCase()),
      status: 'pending',
      rejectionReason: null,
      totalSales: 0,
      averageRating: 0,
      reviewCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection('products').insertOne(productDoc);
    res.status(201).json({ product: mapProductDoc(productDoc as unknown as Record<string, unknown>) });
  } catch (err) {
    if (req.file) {
      try {
        fs.unlinkSync(resolvePrivateFilePath(req.file.filename));
      } catch {
        // Ignore cleanup failure
      }
    }
    handleRouteError(res, err, 'Failed to create product');
  }
});

/**
 * PATCH /api/seller/products/:id
 * Enforces ownership: sellers can only edit their own products.
 */
sellerRouter.patch('/products/:id', digitalAssetUpload.single('digitalFile'), async (req, res) => {
  try {
    const db = await getDb();
    const existing = await db.collection('products').findOne(docIdFilter(req.params.id));

    if (!existing) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    if (String(existing.sellerId) !== req.user!.id) {
      res.status(403).json({ error: 'You can only manage your own products.', code: 'OWNERSHIP_DENIED' });
      return;
    }

    const body = { ...req.body };
    if (typeof body.tags === 'string') {
      try {
        body.tags = JSON.parse(body.tags);
      } catch {
        body.tags = body.tags.split(',').map((t: string) => t.trim()).filter(Boolean);
      }
    }
    if (typeof body.previewImages === 'string') {
      try {
        body.previewImages = JSON.parse(body.previewImages);
      } catch {
        body.previewImages = body.previewImages.split(',').map((t: string) => t.trim()).filter(Boolean);
      }
    }

    const parsed = productFormSchema.parse({
      title: body.title ?? existing.title,
      categorySlug: body.categorySlug ?? existing.categorySlug,
      shortDescription: body.shortDescription ?? existing.shortDescription,
      fullDescription: body.fullDescription ?? existing.fullDescription,
      thumbnailUrl: body.thumbnailUrl ?? existing.thumbnailUrl,
      previewImages: body.previewImages ?? existing.previewImages,
      regularPrice: body.regularPrice ?? existing.regularPrice,
      discountPrice: body.discountPrice !== undefined ? body.discountPrice : existing.discountPrice,
      tags: body.tags ?? existing.tags,
      fileType: body.fileType ?? existing.fileType,
      fileSize: req.file ? formatBytes(req.file.size) : body.fileSize ?? existing.fileSize,
    });

    const categoryDoc = await db.collection('categories').findOne({ slug: parsed.categorySlug });
    const updatePayload: Record<string, unknown> = {
      title: parsed.title,
      categorySlug: parsed.categorySlug,
      categoryName: categoryDoc ? String(categoryDoc.name) : existing.categoryName,
      shortDescription: parsed.shortDescription,
      fullDescription: parsed.fullDescription,
      thumbnailUrl: parsed.thumbnailUrl,
      previewImages: parsed.previewImages.length > 0 ? parsed.previewImages : [parsed.thumbnailUrl],
      regularPrice: parsed.regularPrice,
      discountPrice: parsed.discountPrice,
      effectivePrice: parsed.discountPrice ?? parsed.regularPrice,
      tags: parsed.tags.map((t) => t.toLowerCase()),
      fileType: parsed.fileType.toUpperCase(),
      fileSize: parsed.fileSize,
      updatedAt: new Date(),
    };

    // If a rejected product is edited by the seller, resubmit as pending
    if (existing.status === 'rejected') {
      updatePayload.status = 'pending';
      updatePayload.rejectionReason = null;
    }

    if (req.file) {
      updatePayload.digitalFile = {
        storageKey: req.file.filename,
        originalName: req.file.originalname,
        fileType: parsed.fileType.toUpperCase(),
        fileSizeBytes: req.file.size,
        mimeType: req.file.mimetype || 'application/octet-stream',
      };
    }

    const updated = await db.collection('products').findOneAndUpdate(
      { _id: existing._id },
      { $set: updatePayload },
      { returnDocument: 'after' }
    );

    res.json({ product: mapProductDoc(updated as unknown as Record<string, unknown>) });
  } catch (err) {
    handleRouteError(res, err, 'Failed to update product');
  }
});

/**
 * DELETE /api/seller/products/:id
 */
sellerRouter.delete('/products/:id', async (req, res) => {
  try {
    const db = await getDb();
    const existing = await db.collection('products').findOne(docIdFilter(req.params.id));

    if (!existing) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    if (String(existing.sellerId) !== req.user!.id) {
      res.status(403).json({ error: 'You can only delete your own products.', code: 'OWNERSHIP_DENIED' });
      return;
    }

    await db.collection('products').deleteOne({ _id: existing._id });
    res.json({ message: 'Product removed successfully.' });
  } catch (err) {
    handleRouteError(res, err, 'Failed to delete product');
  }
});

/**
 * GET /api/seller/sales
 * Paid order line items belonging to this seller.
 */
sellerRouter.get('/sales', async (req, res) => {
  try {
    const db = await getDb();
    const sellerId = req.user!.id;
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(24, Math.max(1, Number(req.query.pageSize) || 10));

    const result = await db
      .collection('orders')
      .aggregate([
        { $match: { paymentStatus: 'paid', 'items.sellerId': sellerId } },
        { $unwind: '$items' },
        { $match: { 'items.sellerId': sellerId } },
        { $sort: { createdAt: -1 } },
        {
          $facet: {
            metadata: [{ $count: 'total' }],
            data: [
              { $skip: (page - 1) * pageSize },
              { $limit: pageSize },
              {
                $project: {
                  orderId: { $toString: '$_id' },
                  orderNumber: 1,
                  buyerName: 1,
                  buyerEmail: 1,
                  transactionId: 1,
                  productId: '$items.productId',
                  productTitle: '$items.title',
                  unitPrice: '$items.unitPrice',
                  commissionAmount: '$items.commissionAmount',
                  sellerNetAmount: '$items.sellerNetAmount',
                  createdAt: 1,
                },
              },
            ],
          },
        },
      ])
      .toArray();

    const totalCount = Number(result[0]?.metadata?.[0]?.total ?? 0);
    const items = (result[0]?.data ?? []).map((row: Record<string, unknown>) => ({
      orderId: String(row.orderId),
      orderNumber: String(row.orderNumber),
      buyerName: String(row.buyerName ?? 'Buyer'),
      buyerEmail: String(row.buyerEmail ?? ''),
      transactionId: String(row.transactionId ?? '—'),
      productId: String(row.productId),
      productTitle: String(row.productTitle),
      unitPrice: Number(row.unitPrice ?? 0),
      commissionAmount: Number(row.commissionAmount ?? 0),
      sellerNetAmount: Number(row.sellerNetAmount ?? 0),
      createdAt: new Date(row.createdAt as string | Date).toISOString(),
    }));

    res.json({
      items,
      totalCount,
      currentPage: page,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      pageSize,
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load seller sales');
  }
});

/**
 * GET /api/seller/earnings
 * Detailed 90/10 earnings aggregation per product and per month from paid orders.
 */
sellerRouter.get('/earnings', async (req, res) => {
  try {
    const db = await getDb();
    const sellerId = req.user!.id;

    const [totalsAgg, byProductAgg] = await Promise.all([
      db
        .collection('orders')
        .aggregate([
          { $match: { paymentStatus: 'paid', 'items.sellerId': sellerId } },
          { $unwind: '$items' },
          { $match: { 'items.sellerId': sellerId } },
          {
            $group: {
              _id: null,
              totalUnits: { $sum: 1 },
              grossSales: { $sum: '$items.unitPrice' },
              commissionTotal: { $sum: '$items.commissionAmount' },
              netEarnings: { $sum: '$items.sellerNetAmount' },
            },
          },
        ])
        .toArray(),
      db
        .collection('orders')
        .aggregate([
          { $match: { paymentStatus: 'paid', 'items.sellerId': sellerId } },
          { $unwind: '$items' },
          { $match: { 'items.sellerId': sellerId } },
          {
            $group: {
              _id: '$items.productId',
              title: { $first: '$items.title' },
              unitsSold: { $sum: 1 },
              grossSales: { $sum: '$items.unitPrice' },
              commissionAmount: { $sum: '$items.commissionAmount' },
              netEarnings: { $sum: '$items.sellerNetAmount' },
            },
          },
          { $sort: { netEarnings: -1 } },
        ])
        .toArray(),
    ]);

    const t = totalsAgg[0] ?? { totalUnits: 0, grossSales: 0, commissionTotal: 0, netEarnings: 0 };

    res.json({
      commissionRate: 0.1,
      sellerShareRate: 0.9,
      totals: {
        totalUnits: Number(t.totalUnits ?? 0),
        grossSales: Number(Number(t.grossSales ?? 0).toFixed(2)),
        commissionTotal: Number(Number(t.commissionTotal ?? 0).toFixed(2)),
        netEarnings: Number(Number(t.netEarnings ?? 0).toFixed(2)),
      },
      byProduct: byProductAgg.map((row) => ({
        productId: String(row._id),
        title: String(row.title),
        unitsSold: Number(row.unitsSold ?? 0),
        grossSales: Number(Number(row.grossSales ?? 0).toFixed(2)),
        commissionAmount: Number(Number(row.commissionAmount ?? 0).toFixed(2)),
        netEarnings: Number(Number(row.netEarnings ?? 0).toFixed(2)),
      })),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load seller earnings');
  }
});

/**
 * GET /api/seller/reviews
 */
sellerRouter.get('/reviews', async (req, res) => {
  try {
    const db = await getDb();
    const sellerId = req.user!.id;

    const myProducts = await db
      .collection('products')
      .find({ sellerId }, { projection: { _id: 1, title: 1, slug: 1, thumbnailUrl: 1 } })
      .toArray();

    const productIds = myProducts.map((p) => String(p._id));
    if (productIds.length === 0) {
      res.json({ reviews: [] });
      return;
    }

    const productMap = new Map(myProducts.map((p) => [String(p._id), p]));
    const reviewsRaw = await db
      .collection('reviews')
      .find({ productId: { $in: productIds }, isRemoved: { $ne: true } })
      .sort({ createdAt: -1 })
      .toArray();

    res.json({
      reviews: reviewsRaw.map((r) => {
        const prod = productMap.get(String(r.productId));
        return mapReviewDoc({
          ...(r as unknown as Record<string, unknown>),
          productTitle: prod?.title,
          productSlug: prod?.slug,
          productThumbnail: prod?.thumbnailUrl,
        });
      }),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load product reviews');
  }
});

/**
 * PATCH /api/seller/profile
 */
const sellerProfileSchema = z.object({
  name: z.string().trim().min(2).max(80),
  image: z.string().trim().optional().nullable(),
  storeName: z.string().trim().min(2).max(80),
  storeBio: z.string().trim().max(1000).optional().nullable(),
});

sellerRouter.patch('/profile', async (req, res) => {
  try {
    const parsed = sellerProfileSchema.parse(req.body);
    const db = await getDb();

    const updated = await db.collection('users').findOneAndUpdate(
      userIdFilter(req.user!.id),
      {
        $set: {
          name: parsed.name,
          image: parsed.image || null,
          storeName: parsed.storeName,
          storeBio: parsed.storeBio || '',
          updatedAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      res.status(404).json({ error: 'Seller account not found.' });
      return;
    }

    res.json({ user: mapUserDoc(updated as unknown as Record<string, unknown>) });
  } catch (err) {
    handleRouteError(res, err, 'Failed to update seller profile');
  }
});
