import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { getDb, docIdFilter, userIdFilter } from '../db/mongo.ts';
import { verifyToken, verifyAdmin, mapUserDoc } from '../middleware/auth.ts';
import {
  attachSellersToProducts,
  escapeRegex,
  handleRouteError,
  mapCouponDoc,
  mapOrderDoc,
  mapPaymentDoc,
  mapReviewDoc,
  mapSellerApplicationDoc,
  recalculateProductRating,
} from '../utils/mappers.ts';
import { couponSchema } from '../../shared/types.ts';

export const adminRouter = Router();

adminRouter.use(verifyToken, verifyAdmin);

/**
 * GET /api/admin/overview
 * MongoDB Aggregation Pipelines for platform KPIs, verified gross revenue,
 * monthly sales & revenue charts, user registration stats, and category distribution.
 */
adminRouter.get('/overview', async (_req, res) => {
  try {
    const db = await getDb();

    const [
      userCountsAgg,
      productCountsAgg,
      orderSummaryAgg,
      monthlySalesAgg,
      monthlyUsersAgg,
      categoryDistAgg,
      pendingSellerApps,
    ] = await Promise.all([
      db
        .collection('users')
        .aggregate([
          { $group: { _id: '$role', count: { $sum: 1 } } },
        ])
        .toArray(),
      db
        .collection('products')
        .aggregate([
          { $group: { _id: '$status', count: { $sum: 1 } } },
        ])
        .toArray(),
      db
        .collection('orders')
        .aggregate([
          {
            $facet: {
              allOrders: [{ $count: 'count' }],
              paidRevenue: [
                { $match: { paymentStatus: 'paid' } },
                {
                  $group: {
                    _id: null,
                    verifiedGrossRevenue: { $sum: '$totalAmount' },
                    paidOrderCount: { $sum: 1 },
                  },
                },
              ],
            },
          },
        ])
        .toArray(),
      db
        .collection('orders')
        .aggregate([
          { $match: { paymentStatus: 'paid' } },
          {
            $group: {
              _id: {
                year: { $year: '$createdAt' },
                month: { $month: '$createdAt' },
              },
              orders: { $sum: 1 },
              revenue: { $sum: '$totalAmount' },
            },
          },
          { $sort: { '_id.year': 1, '_id.month': 1 } },
          { $limit: 12 },
        ])
        .toArray(),
      db
        .collection('users')
        .aggregate([
          {
            $group: {
              _id: {
                year: { $year: '$createdAt' },
                month: { $month: '$createdAt' },
              },
              registrations: { $sum: 1 },
            },
          },
          { $sort: { '_id.year': 1, '_id.month': 1 } },
          { $limit: 12 },
        ])
        .toArray(),
      db
        .collection('products')
        .aggregate([
          { $match: { status: 'approved' } },
          {
            $group: {
              _id: '$categoryName',
              count: { $sum: 1 },
              sales: { $sum: '$totalSales' },
            },
          },
          { $sort: { count: -1 } },
        ])
        .toArray(),
      db.collection('sellerApplications').countDocuments({ status: 'pending' }),
    ]);

    const roleCounts: Record<string, number> = { buyer: 0, seller: 0, admin: 0 };
    let totalUsers = 0;
    for (const r of userCountsAgg) {
      roleCounts[String(r._id || 'buyer')] = Number(r.count);
      totalUsers += Number(r.count);
    }

    const prodCounts: Record<string, number> = { approved: 0, pending: 0, rejected: 0, archived: 0 };
    let totalProducts = 0;
    for (const p of productCountsAgg) {
      prodCounts[String(p._id || 'pending')] = Number(p.count);
      totalProducts += Number(p.count);
    }

    const orderFacet = orderSummaryAgg[0] ?? {};
    const totalOrders = Number(orderFacet.allOrders?.[0]?.count ?? 0);
    const verifiedGrossRevenue = Number(Number(orderFacet.paidRevenue?.[0]?.verifiedGrossRevenue ?? 0).toFixed(2));
    const paidOrders = Number(orderFacet.paidRevenue?.[0]?.paidOrderCount ?? 0);

    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    res.json({
      stats: {
        totalUsers,
        totalSellers: roleCounts.seller,
        totalBuyers: roleCounts.buyer,
        totalAdmins: roleCounts.admin,
        totalProducts,
        pendingProductApprovals: prodCounts.pending,
        pendingSellerApplications: pendingSellerApps,
        pendingApprovals: prodCounts.pending + pendingSellerApps,
        totalOrders,
        paidOrders,
        verifiedGrossRevenue,
      },
      monthlyRevenueChart: monthlySalesAgg.map((m) => ({
        month: `${monthNames[(Number(m._id.month) - 1) % 12]} ${m._id.year}`,
        orders: Number(m.orders ?? 0),
        revenue: Number(Number(m.revenue ?? 0).toFixed(2)),
      })),
      userRegistrationsChart: monthlyUsersAgg.map((m) => ({
        month: `${monthNames[(Number(m._id.month) - 1) % 12]} ${m._id.year}`,
        registrations: Number(m.registrations ?? 0),
      })),
      categoryDistribution: categoryDistAgg.map((c) => ({
        name: String(c._id || 'Uncategorized'),
        count: Number(c.count ?? 0),
        sales: Number(c.sales ?? 0),
      })),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load admin overview');
  }
});

/**
 * GET /api/admin/users
 */
adminRouter.get('/users', async (req, res) => {
  try {
    const db = await getDb();
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const role = typeof req.query.role === 'string' ? req.query.role : 'all';
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(30, Math.max(1, Number(req.query.pageSize) || 10));

    const filter: Record<string, unknown> = {};
    if (role !== 'all') filter.role = role;
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ name: rx }, { email: rx }, { storeName: rx }];
    }

    const [totalCount, docs] = await Promise.all([
      db.collection('users').countDocuments(filter),
      db
        .collection('users')
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
    ]);

    res.json({
      items: docs.map((u) => mapUserDoc(u as unknown as Record<string, unknown>)),
      totalCount,
      currentPage: page,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      pageSize,
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load users');
  }
});

/**
 * PATCH /api/admin/users/:userId
 * Change role, block/unblock, or toggle Verified Seller badge.
 * Safeguard: prevents accidental demotion or blocking of the only active Admin!
 */
const adminUserUpdateSchema = z.object({
  role: z.enum(['buyer', 'seller', 'admin']).optional(),
  isBlocked: z.boolean().optional(),
  isVerifiedSeller: z.boolean().optional(),
});

adminRouter.patch('/users/:userId', async (req, res) => {
  try {
    const parsed = adminUserUpdateSchema.parse(req.body);
    const db = await getDb();
    const targetUser = await db.collection('users').findOne(userIdFilter(req.params.userId));

    if (!targetUser) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    const isCurrentlyActiveAdmin = targetUser.role === 'admin' && !targetUser.isBlocked;
    const wouldLoseAdminAccess =
      (parsed.role !== undefined && parsed.role !== 'admin') ||
      parsed.isBlocked === true;

    if (isCurrentlyActiveAdmin && wouldLoseAdminAccess) {
      const activeAdminCount = await db.collection('users').countDocuments({
        role: 'admin',
        isBlocked: { $ne: true },
      });
      if (activeAdminCount <= 1) {
        res.status(409).json({
          error: 'Action blocked: you cannot demote or block the only active Administrator.',
          code: 'LAST_ADMIN_PROTECTED',
        });
        return;
      }
    }

    const update: Record<string, unknown> = { updatedAt: new Date() };
    if (parsed.role !== undefined) update.role = parsed.role;
    if (parsed.isBlocked !== undefined) update.isBlocked = parsed.isBlocked;
    if (parsed.isVerifiedSeller !== undefined) update.isVerifiedSeller = parsed.isVerifiedSeller;

    const updated = await db.collection('users').findOneAndUpdate(
      { _id: targetUser._id },
      { $set: update },
      { returnDocument: 'after' }
    );

    res.json({ user: mapUserDoc(updated as unknown as Record<string, unknown>) });
  } catch (err) {
    handleRouteError(res, err, 'Failed to update user');
  }
});

/**
 * GET /api/admin/seller-applications
 */
adminRouter.get('/seller-applications', async (req, res) => {
  try {
    const db = await getDb();
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const filter: Record<string, unknown> = {};
    if (status !== 'all') filter.status = status;

    const docs = await db
      .collection('sellerApplications')
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    res.json({
      applications: docs.map((d) => mapSellerApplicationDoc(d as unknown as Record<string, unknown>)),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load seller applications');
  }
});

/**
 * PATCH /api/admin/seller-applications/:id
 * Approve -> automatically promotes user role to `seller`, sets storeName/storeBio,
 * and optionally grants Verified Seller badge. Reject -> records admin note.
 */
const reviewAppSchema = z.object({
  action: z.enum(['approve', 'reject']),
  adminNote: z.string().trim().max(500).optional(),
  grantVerifiedBadge: z.boolean().optional(),
});

adminRouter.patch('/seller-applications/:id', async (req, res) => {
  try {
    const parsed = reviewAppSchema.parse(req.body);
    const db = await getDb();

    const application = await db.collection('sellerApplications').findOne(docIdFilter(req.params.id));
    if (!application) {
      res.status(404).json({ error: 'Seller application not found.' });
      return;
    }

    if (parsed.action === 'reject' && (!parsed.adminNote || parsed.adminNote.length < 5)) {
      res.status(400).json({ error: 'Please provide a brief rejection reason (at least 5 characters).' });
      return;
    }

    const nextStatus = parsed.action === 'approve' ? 'approved' : 'rejected';
    const now = new Date();

    const updatedApp = await db.collection('sellerApplications').findOneAndUpdate(
      { _id: application._id },
      {
        $set: {
          status: nextStatus,
          adminNote: parsed.adminNote || null,
          reviewedBy: req.user!.id,
          reviewedAt: now,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    );

    if (parsed.action === 'approve') {
      await db.collection('users').updateOne(userIdFilter(String(application.userId)), {
        $set: {
          role: 'seller',
          storeName: application.storeName,
          storeBio: application.storeDescription,
          isVerifiedSeller: Boolean(parsed.grantVerifiedBadge),
          updatedAt: now,
        },
      });
    }

    res.json({
      application: mapSellerApplicationDoc(updatedApp as unknown as Record<string, unknown>),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to review seller application');
  }
});

/**
 * GET /api/admin/products
 */
adminRouter.get('/products', async (req, res) => {
  try {
    const db = await getDb();
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(30, Math.max(1, Number(req.query.pageSize) || 10));

    const filter: Record<string, unknown> = {};
    if (status !== 'all') filter.status = status;
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ title: rx }, { categoryName: rx }, { tags: rx }];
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

    const items = await attachSellersToProducts(db, docs as unknown as Record<string, unknown>[]);

    res.json({
      items,
      totalCount,
      currentPage: page,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      pageSize,
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load products');
  }
});

/**
 * PATCH /api/admin/products/:id/status
 * Approve, Reject (requires rejectionReason), or Archive.
 */
const productStatusSchema = z.object({
  status: z.enum(['approved', 'rejected', 'archived', 'pending']),
  rejectionReason: z.string().trim().max(500).optional().nullable(),
});

adminRouter.patch('/products/:id/status', async (req, res) => {
  try {
    const parsed = productStatusSchema.parse(req.body);
    if (parsed.status === 'rejected' && (!parsed.rejectionReason || parsed.rejectionReason.length < 5)) {
      res.status(400).json({ error: 'A rejection reason (at least 5 characters) is required when rejecting a product.' });
      return;
    }

    const db = await getDb();
    const updated = await db.collection('products').findOneAndUpdate(
      docIdFilter(req.params.id),
      {
        $set: {
          status: parsed.status,
          rejectionReason: parsed.status === 'rejected' ? parsed.rejectionReason : null,
          updatedAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    const [hydrated] = await attachSellersToProducts(db, [updated as unknown as Record<string, unknown>]);
    res.json({ product: hydrated });
  } catch (err) {
    handleRouteError(res, err, 'Failed to update product status');
  }
});

/**
 * DELETE /api/admin/products/:id
 */
adminRouter.delete('/products/:id', async (req, res) => {
  try {
    const db = await getDb();
    const result = await db.collection('products').deleteOne(docIdFilter(req.params.id));
    if (result.deletedCount === 0) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    res.json({ message: 'Product deleted permanently.' });
  } catch (err) {
    handleRouteError(res, err, 'Failed to delete product');
  }
});

/**
 * GET /api/admin/orders
 * Search by Order ID or Buyer Email, filter by Payment Status, paginated.
 */
adminRouter.get('/orders', async (req, res) => {
  try {
    const db = await getDb();
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(30, Math.max(1, Number(req.query.pageSize) || 10));

    const filter: Record<string, unknown> = {};
    if (status !== 'all') filter.paymentStatus = status;
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ orderNumber: rx }, { buyerEmail: rx }, { buyerName: rx }, { transactionId: rx }];
    }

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
      items: docs.map((o) => mapOrderDoc(o as unknown as Record<string, unknown>)),
      totalCount,
      currentPage: page,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      pageSize,
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load orders');
  }
});

/**
 * GET /api/admin/payments
 */
adminRouter.get('/payments', async (req, res) => {
  try {
    const db = await getDb();
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(30, Math.max(1, Number(req.query.pageSize) || 10));

    const filter: Record<string, unknown> = {};
    if (status !== 'all') filter.status = status;
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ transactionId: rx }, { orderNumber: rx }, { buyerEmail: rx }];
    }

    const [totalCount, docs] = await Promise.all([
      db.collection('payments').countDocuments(filter),
      db
        .collection('payments')
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
    ]);

    res.json({
      items: docs.map((p) => mapPaymentDoc(p as unknown as Record<string, unknown>)),
      totalCount,
      currentPage: page,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      pageSize,
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load payments');
  }
});

/**
 * GET /api/admin/reviews
 */
adminRouter.get('/reviews', async (_req, res) => {
  try {
    const db = await getDb();
    const docs = await db
      .collection('reviews')
      .aggregate([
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
      reviews: docs.map((r) => mapReviewDoc(r as unknown as Record<string, unknown>)),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load reviews');
  }
});

/**
 * PATCH /api/admin/reviews/:id/moderate
 * Remove an inappropriate review with mandatory moderation reason.
 */
const moderateReviewSchema = z.object({
  moderationReason: z.string().trim().min(5, 'Moderation reason must be at least 5 characters').max(500),
});

adminRouter.patch('/reviews/:id/moderate', async (req, res) => {
  try {
    const parsed = moderateReviewSchema.parse(req.body);
    const db = await getDb();

    const updated = await db.collection('reviews').findOneAndUpdate(
      docIdFilter(req.params.id),
      {
        $set: {
          isRemoved: true,
          moderationReason: parsed.moderationReason,
          moderatedBy: req.user!.id,
          updatedAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      res.status(404).json({ error: 'Review not found.' });
      return;
    }

    await recalculateProductRating(db, String(updated.productId));
    res.json({ review: mapReviewDoc(updated as unknown as Record<string, unknown>) });
  } catch (err) {
    handleRouteError(res, err, 'Failed to moderate review');
  }
});

/**
 * Admin Coupon Management (Confirmed Optional Feature)
 */
adminRouter.get('/coupons', async (_req, res) => {
  try {
    const db = await getDb();
    const docs = await db.collection('coupons').find().sort({ createdAt: -1 }).toArray();
    res.json({ coupons: docs.map((c) => mapCouponDoc(c as unknown as Record<string, unknown>)) });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load coupons');
  }
});

adminRouter.post('/coupons', async (req, res) => {
  try {
    const parsed = couponSchema.parse(req.body);
    const db = await getDb();
    const normalizedCode = parsed.code.toUpperCase();

    if (parsed.discountType === 'percent' && parsed.discountValue > 90) {
      res.status(400).json({ error: 'Percentage coupon cannot exceed 90%.' });
      return;
    }

    const exists = await db.collection('coupons').findOne({ code: normalizedCode });
    if (exists) {
      res.status(409).json({ error: `Coupon code ${normalizedCode} already exists.` });
      return;
    }

    const now = new Date();
    const doc = {
      _id: new ObjectId(),
      code: normalizedCode,
      discountType: parsed.discountType,
      discountValue: parsed.discountValue,
      minOrderAmount: parsed.minOrderAmount,
      maxUses: parsed.maxUses,
      usedCount: 0,
      expiresAt: parsed.expiresAt ? new Date(parsed.expiresAt) : null,
      isActive: true,
      createdBy: req.user!.id,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection('coupons').insertOne(doc);
    res.status(201).json({ coupon: mapCouponDoc(doc as unknown as Record<string, unknown>) });
  } catch (err) {
    handleRouteError(res, err, 'Failed to create coupon');
  }
});

adminRouter.patch('/coupons/:id', async (req, res) => {
  try {
    const db = await getDb();
    const isActive = Boolean(req.body?.isActive);
    const updated = await db.collection('coupons').findOneAndUpdate(
      docIdFilter(req.params.id),
      { $set: { isActive, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      res.status(404).json({ error: 'Coupon not found.' });
      return;
    }
    res.json({ coupon: mapCouponDoc(updated as unknown as Record<string, unknown>) });
  } catch (err) {
    handleRouteError(res, err, 'Failed to update coupon');
  }
});

adminRouter.delete('/coupons/:id', async (req, res) => {
  try {
    const db = await getDb();
    await db.collection('coupons').deleteOne(docIdFilter(req.params.id));
    res.json({ message: 'Coupon deleted.' });
  } catch (err) {
    handleRouteError(res, err, 'Failed to delete coupon');
  }
});
