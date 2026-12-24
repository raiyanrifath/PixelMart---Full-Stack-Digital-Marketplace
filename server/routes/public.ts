import { Router } from 'express';
import { getDb, docIdFilter, userIdFilter } from '../db/mongo.ts';
import { optionalAuth } from '../middleware/auth.ts';
import {
  attachSellersToProducts,
  escapeRegex,
  handleRouteError,
  mapCategoryDoc,
  mapReviewDoc,
} from '../utils/mappers.ts';
import { contactSchema } from '../../shared/types.ts';

export const publicRouter = Router();

/**
 * GET /api/public/home
 * Aggregates live homepage marketplace sections directly from MongoDB:
 * Featured Products (6), Trending Products (totalSales), Featured Creators,
 * Customer Reviews (4+), Recently Added, and Categories with live counts.
 */
publicRouter.get('/home', async (_req, res) => {
  try {
    const db = await getDb();

    const [
      featuredDocs,
      trendingDocs,
      recentDocs,
      categoryDocs,
      categoryCounts,
      featuredCreatorsRaw,
      reviewsRaw,
      marketplaceTotals,
    ] = await Promise.all([
      db
        .collection('products')
        .find({ status: 'approved' })
        .sort({ averageRating: -1, totalSales: -1 })
        .limit(6)
        .toArray(),
      db
        .collection('products')
        .find({ status: 'approved' })
        .sort({ totalSales: -1, averageRating: -1 })
        .limit(4)
        .toArray(),
      db
        .collection('products')
        .find({ status: 'approved' })
        .sort({ createdAt: -1 })
        .limit(4)
        .toArray(),
      db.collection('categories').find().sort({ name: 1 }).toArray(),
      db
        .collection('products')
        .aggregate([
          { $match: { status: 'approved' } },
          { $group: { _id: '$categorySlug', count: { $sum: 1 } } },
        ])
        .toArray(),
      // MongoDB Aggregation Pipeline: Featured Creators with published product count & total sales
      db
        .collection('products')
        .aggregate([
          { $match: { status: 'approved' } },
          {
            $group: {
              _id: '$sellerId',
              publishedCount: { $sum: 1 },
              totalSales: { $sum: '$totalSales' },
              avgRating: { $avg: '$averageRating' },
            },
          },
          { $sort: { totalSales: -1, publishedCount: -1 } },
          { $limit: 4 },
          {
            $lookup: {
              from: 'users',
              let: { sid: '$_id' },
              pipeline: [
                { $addFields: { idStr: { $toString: '$_id' } } },
                { $match: { $expr: { $eq: ['$idStr', '$$sid'] } } },
                {
                  $project: {
                    name: 1,
                    image: 1,
                    storeName: 1,
                    storeBio: 1,
                    isVerifiedSeller: 1,
                  },
                },
              ],
              as: 'sellerDoc',
            },
          },
          { $unwind: '$sellerDoc' },
        ])
        .toArray(),
      // Genuine verified customer reviews joined with product details
      db
        .collection('reviews')
        .aggregate([
          { $match: { isRemoved: { $ne: true } } },
          { $sort: { rating: -1, createdAt: -1 } },
          { $limit: 6 },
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
        .toArray(),
      db
        .collection('products')
        .aggregate([
          { $match: { status: 'approved' } },
          {
            $group: {
              _id: null,
              totalProducts: { $sum: 1 },
              totalSales: { $sum: '$totalSales' },
              avgRating: { $avg: '$averageRating' },
            },
          },
        ])
        .toArray(),
    ]);

    const countMap = new Map<string, number>();
    for (const c of categoryCounts) {
      countMap.set(String(c._id), Number(c.count));
    }

    const [featuredProducts, trendingProducts, recentProducts] = await Promise.all([
      attachSellersToProducts(db, featuredDocs as unknown as Record<string, unknown>[]),
      attachSellersToProducts(db, trendingDocs as unknown as Record<string, unknown>[]),
      attachSellersToProducts(db, recentDocs as unknown as Record<string, unknown>[]),
    ]);

    const featuredCreators = featuredCreatorsRaw.map((row) => ({
      id: String(row._id),
      name: String(row.sellerDoc?.name ?? 'Creator'),
      image: (row.sellerDoc?.image as string | null) ?? null,
      storeName: String(row.sellerDoc?.storeName ?? row.sellerDoc?.name ?? 'Independent Studio'),
      storeBio: String(row.sellerDoc?.storeBio ?? ''),
      isVerifiedSeller: Boolean(row.sellerDoc?.isVerifiedSeller),
      publishedCount: Number(row.publishedCount ?? 0),
      totalSales: Number(row.totalSales ?? 0),
      averageRating: Number(Number(row.avgRating ?? 0).toFixed(1)),
    }));

    const sellerCount = await db.collection('users').countDocuments({ role: 'seller', isBlocked: { $ne: true } });

    res.json({
      featuredProducts,
      trendingProducts,
      recentProducts,
      featuredCreators,
      reviews: reviewsRaw.map((r) => mapReviewDoc(r as unknown as Record<string, unknown>)),
      categories: categoryDocs.map((c) =>
        mapCategoryDoc(c as unknown as Record<string, unknown>, countMap.get(String(c.slug)) ?? 0)
      ),
      stats: {
        totalProducts: Number(marketplaceTotals[0]?.totalProducts ?? 0),
        totalSales: Number(marketplaceTotals[0]?.totalSales ?? 0),
        averageRating: Number(Number(marketplaceTotals[0]?.avgRating ?? 0).toFixed(1)),
        totalCreators: sellerCount,
      },
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load marketplace home data');
  }
});

/**
 * GET /api/public/categories
 */
publicRouter.get('/categories', async (_req, res) => {
  try {
    const db = await getDb();
    const [categories, counts] = await Promise.all([
      db.collection('categories').find().sort({ name: 1 }).toArray(),
      db
        .collection('products')
        .aggregate([
          { $match: { status: 'approved' } },
          { $group: { _id: '$categorySlug', count: { $sum: 1 } } },
        ])
        .toArray(),
    ]);

    const countMap = new Map(counts.map((c) => [String(c._id), Number(c.count)]));
    res.json({
      categories: categories.map((c) =>
        mapCategoryDoc(c as unknown as Record<string, unknown>, countMap.get(String(c.slug)) ?? 0)
      ),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to fetch categories');
  }
});

/**
 * GET /api/public/products
 * Challenge 1 & 2: Full server-side search, filtering, sorting, and pagination.
 * Only approved products are returned publicly.
 */
publicRouter.get('/products', async (req, res) => {
  try {
    const db = await getDb();

    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const fileType = typeof req.query.fileType === 'string' ? req.query.fileType.trim() : '';
    const minPrice = req.query.minPrice !== undefined && req.query.minPrice !== '' ? Number(req.query.minPrice) : null;
    const maxPrice = req.query.maxPrice !== undefined && req.query.maxPrice !== '' ? Number(req.query.maxPrice) : null;
    const minRating = req.query.minRating !== undefined && req.query.minRating !== '' ? Number(req.query.minRating) : null;
    const sortKey = typeof req.query.sort === 'string' ? req.query.sort : 'best_selling';
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(24, Math.max(1, Number(req.query.pageSize) || 9));

    const filter: Record<string, unknown> = { status: 'approved' };

    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [
        { title: rx },
        { shortDescription: rx },
        { fullDescription: rx },
        { tags: rx },
        { fileType: rx },
        { categoryName: rx },
      ];
    }

    if (category && category !== 'all') {
      filter.categorySlug = category;
    }

    if (fileType && fileType !== 'all') {
      filter.fileType = new RegExp(escapeRegex(fileType), 'i');
    }

    if (minPrice !== null && !Number.isNaN(minPrice)) {
      filter.effectivePrice = {
        ...((filter.effectivePrice as Record<string, unknown>) || {}),
        $gte: minPrice,
      };
    }

    if (maxPrice !== null && !Number.isNaN(maxPrice)) {
      filter.effectivePrice = {
        ...((filter.effectivePrice as Record<string, unknown>) || {}),
        $lte: maxPrice,
      };
    }

    if (minRating !== null && !Number.isNaN(minRating) && minRating > 0) {
      filter.averageRating = { $gte: minRating };
    }

    let sortStage: Record<string, 1 | -1> = { totalSales: -1, createdAt: -1 };
    switch (sortKey) {
      case 'price_asc':
        sortStage = { effectivePrice: 1, createdAt: -1 };
        break;
      case 'price_desc':
        sortStage = { effectivePrice: -1, createdAt: -1 };
        break;
      case 'newest':
        sortStage = { createdAt: -1 };
        break;
      case 'best_selling':
      default:
        sortStage = { totalSales: -1, averageRating: -1 };
        break;
    }

    const skip = (page - 1) * pageSize;

    const [totalCount, docs, availableFileTypes] = await Promise.all([
      db.collection('products').countDocuments(filter),
      db.collection('products').find(filter).sort(sortStage).skip(skip).limit(pageSize).toArray(),
      db.collection('products').distinct('fileType', { status: 'approved' }),
    ]);

    const items = await attachSellersToProducts(db, docs as unknown as Record<string, unknown>[]);
    const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

    res.json({
      items,
      totalCount,
      currentPage: page,
      totalPages,
      pageSize,
      availableFileTypes: availableFileTypes.map(String).sort(),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to query marketplace products');
  }
});

/**
 * GET /api/public/products/:slugOrId
 * Returns product details, seller profile, verified reviews, related products,
 * and caller purchase/review eligibility if authenticated.
 */
publicRouter.get('/products/:slugOrId', optionalAuth, async (req, res) => {
  try {
    const db = await getDb();
    const { slugOrId } = req.params;

    const bySlug = await db.collection('products').findOne({ slug: slugOrId });
    const productDoc = bySlug ?? (await db.collection('products').findOne(docIdFilter(slugOrId)));

    if (!productDoc) {
      res.status(404).json({ error: 'Product not found.', code: 'NOT_FOUND' });
      return;
    }

    const isOwner = req.user && String(productDoc.sellerId) === req.user.id;
    const isAdmin = req.user?.role === 'admin';
    if (productDoc.status !== 'approved' && !isOwner && !isAdmin) {
      res.status(404).json({ error: 'Product not available.', code: 'NOT_FOUND' });
      return;
    }

    const productId = String(productDoc._id);
    const [hydrated] = await attachSellersToProducts(db, [productDoc as unknown as Record<string, unknown>]);

    const [reviewsRaw, relatedDocs, sellerPublishedCount] = await Promise.all([
      db
        .collection('reviews')
        .find({ productId, isRemoved: { $ne: true } })
        .sort({ createdAt: -1 })
        .toArray(),
      db
        .collection('products')
        .find({
          status: 'approved',
          categorySlug: productDoc.categorySlug,
          _id: { $ne: productDoc._id },
        })
        .sort({ totalSales: -1 })
        .limit(3)
        .toArray(),
      db.collection('products').countDocuments({
        sellerId: String(productDoc.sellerId),
        status: 'approved',
      }),
    ]);

    if (hydrated.seller) {
      hydrated.seller.publishedCount = sellerPublishedCount;
    }

    let hasPurchased = false;
    let userReview = null;
    if (req.user) {
      const paidOrder = await db.collection('orders').findOne({
        buyerId: req.user.id,
        paymentStatus: 'paid',
        'items.productId': productId,
      });
      hasPurchased = Boolean(paidOrder);

      const existingRev = await db.collection('reviews').findOne({
        productId,
        buyerId: req.user.id,
      });
      if (existingRev && !existingRev.isRemoved) {
        userReview = mapReviewDoc(existingRev as unknown as Record<string, unknown>);
      }
    }

    const relatedProducts = await attachSellersToProducts(
      db,
      relatedDocs as unknown as Record<string, unknown>[]
    );

    res.json({
      product: hydrated,
      reviews: reviewsRaw.map((r) => mapReviewDoc(r as unknown as Record<string, unknown>)),
      relatedProducts,
      viewerContext: {
        hasPurchased,
        canReview: Boolean(req.user && hasPurchased && String(productDoc.sellerId) !== req.user.id),
        userReview,
      },
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to fetch product details');
  }
});

/**
 * GET /api/public/sellers/:sellerId
 */
publicRouter.get('/sellers/:sellerId', async (req, res) => {
  try {
    const db = await getDb();
    const { sellerId } = req.params;

    const userDoc = await db.collection('users').findOne(userIdFilter(sellerId));
    if (!userDoc || userDoc.isBlocked) {
      res.status(404).json({ error: 'Creator profile not found.', code: 'NOT_FOUND' });
      return;
    }

    const canonicalId = String(userDoc._id);
    const productDocs = await db
      .collection('products')
      .find({ sellerId: canonicalId, status: 'approved' })
      .sort({ totalSales: -1, createdAt: -1 })
      .toArray();

    const products = await attachSellersToProducts(db, productDocs as unknown as Record<string, unknown>[]);
    const totalSales = products.reduce((sum, p) => sum + p.totalSales, 0);
    const rated = products.filter((p) => p.averageRating > 0);
    const avgRating =
      rated.length > 0
        ? Number((rated.reduce((s, p) => s + p.averageRating, 0) / rated.length).toFixed(1))
        : 0;

    res.json({
      seller: {
        id: canonicalId,
        name: String(userDoc.name ?? 'Creator'),
        image: (userDoc.image as string | null) ?? null,
        storeName: String(userDoc.storeName ?? userDoc.name ?? 'Creator Studio'),
        storeBio: String(userDoc.storeBio ?? ''),
        isVerifiedSeller: Boolean(userDoc.isVerifiedSeller),
        publishedCount: products.length,
        totalSales,
        averageRating: avgRating,
        joinedAt: userDoc.createdAt ? new Date(userDoc.createdAt as string | Date).toISOString() : null,
      },
      products,
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load creator profile');
  }
});

/**
 * POST /api/public/contact
 */
publicRouter.post('/contact', async (req, res) => {
  try {
    const parsed = contactSchema.parse(req.body);
    const db = await getDb();
    await db.collection('contactMessages').insertOne({
      ...parsed,
      status: 'received',
      createdAt: new Date(),
    });
    res.status(201).json({ message: 'Your inquiry has been received. Our team will respond within 1 business day.' });
  } catch (err) {
    handleRouteError(res, err, 'Failed to submit contact form');
  }
});
