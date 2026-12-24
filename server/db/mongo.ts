import fs from 'fs';
import path from 'path';
import { Db, MongoClient, ObjectId } from 'mongodb';
import { env } from '../config/env.ts';
import { createLocalMongoConnection } from './localMongo.ts';

export class DbUnavailableError extends Error {
  statusCode = 503;
  code = 'DB_NOT_CONFIGURED';
  constructor(message = 'Database connection is currently unavailable.') {
    super(message);
    this.name = 'DbUnavailableError';
  }
}

let cachedClient: MongoClient | null = null;
let cachedDb: Db | null = null;
let databaseMode: 'atlas' | 'local' = 'local';
let initializedPromise: Promise<{ client: MongoClient; db: Db }> | null = null;

export const PRIVATE_PRODUCTS_DIR = path.resolve(process.cwd(), 'private_storage', 'products');

export function isDbConfigured(): boolean {
  return Boolean(env.mongodbUri);
}

export function getDatabaseMode(): 'atlas' | 'local' {
  return databaseMode;
}

export function toObjectIdSafe(id: string): ObjectId | null {
  return ObjectId.isValid(id) && String(new ObjectId(id)) === id ? new ObjectId(id) : null;
}

export function userIdFilter(userId: string): Record<string, unknown> {
  const oid = toObjectIdSafe(userId);
  if (oid) {
    return { $or: [{ _id: oid }, { _id: userId as unknown as ObjectId }, { id: userId }] };
  }
  return { $or: [{ _id: userId as unknown as ObjectId }, { id: userId }] };
}

export function docIdFilter(id: string): Record<string, unknown> {
  const oid = toObjectIdSafe(id);
  if (oid) {
    return { _id: oid };
  }
  return { _id: id as unknown as ObjectId };
}

export async function connectMongo(): Promise<{ client: MongoClient; db: Db }> {
  if (cachedClient && cachedDb) {
    return { client: cachedClient, db: cachedDb };
  }
  if (!initializedPromise) {
    initializedPromise = (async () => {
      let client: MongoClient;
      let db: Db;

      if (env.mongodbUri) {
        client = new MongoClient(env.mongodbUri, {
          maxPoolSize: 20,
          minPoolSize: 2,
          serverSelectionTimeoutMS: 8000,
        });
        await client.connect();
        db = client.db(env.mongodbDbName);
        databaseMode = 'atlas';
      } else {
        const local = createLocalMongoConnection();
        client = local.client;
        db = local.db;
        databaseMode = 'local';
      }

      cachedClient = client;
      cachedDb = db;
      await ensureIndexes(db);
      await seedInitialCatalogIfEmpty(db);
      return { client, db };
    })().catch((err) => {
      initializedPromise = null;
      throw err;
    });
  }
  return initializedPromise;
}

export async function getDb(): Promise<Db> {
  const { db } = await connectMongo();
  return db;
}

async function ensureIndexes(db: Db): Promise<void> {
  await Promise.all([
    db.collection('users').createIndex({ email: 1 }, { unique: true, sparse: true }),
    db.collection('users').createIndex({ role: 1, isBlocked: 1 }),
    db.collection('categories').createIndex({ slug: 1 }, { unique: true }),
    db.collection('products').createIndex({ slug: 1 }, { unique: true }),
    db.collection('products').createIndex(
      { title: 'text', shortDescription: 'text', fullDescription: 'text', tags: 'text' },
      { name: 'products_text_search', weights: { title: 10, tags: 6, shortDescription: 4, fullDescription: 2 } }
    ),
    db.collection('products').createIndex({ status: 1, categorySlug: 1, effectivePrice: 1 }),
    db.collection('products').createIndex({ status: 1, totalSales: -1 }),
    db.collection('products').createIndex({ status: 1, createdAt: -1 }),
    db.collection('products').createIndex({ status: 1, averageRating: -1 }),
    db.collection('products').createIndex({ sellerId: 1, status: 1 }),
    db.collection('sellerApplications').createIndex({ userId: 1, status: 1 }),
    db.collection('sellerApplications').createIndex({ status: 1, createdAt: -1 }),
    db.collection('coupons').createIndex({ code: 1 }, { unique: true }),
    db.collection('orders').createIndex({ orderNumber: 1 }, { unique: true }),
    db.collection('orders').createIndex({ buyerId: 1, paymentStatus: 1, createdAt: -1 }),
    db.collection('orders').createIndex({ 'items.sellerId': 1, paymentStatus: 1 }),
    db.collection('orders').createIndex({ stripeSessionId: 1 }, { unique: true, sparse: true }),
    db.collection('payments').createIndex({ transactionId: 1 }, { unique: true }),
    db.collection('payments').createIndex({ orderId: 1 }),
    db.collection('payments').createIndex({ rawEventId: 1 }, { unique: true, sparse: true }),
    db.collection('payments').createIndex({ status: 1, validatedAt: -1 }),
    db.collection('reviews').createIndex({ productId: 1, buyerId: 1 }, { unique: true }),
    db.collection('reviews').createIndex({ productId: 1, isRemoved: 1, createdAt: -1 }),
  ]);
}

function ensurePrivateStarterArtifact(storageKey: string, title: string, category: string, filesList: string[]): number {
  fs.mkdirSync(PRIVATE_PRODUCTS_DIR, { recursive: true });
  const filePath = path.resolve(PRIVATE_PRODUCTS_DIR, storageKey);
  if (!filePath.startsWith(PRIVATE_PRODUCTS_DIR + path.sep)) {
    throw new Error('Invalid private storage key');
  }
  if (!fs.existsSync(filePath)) {
    const payload = JSON.stringify(
      {
        marketplace: 'PixelMart',
        product: title,
        category,
        license: 'Standard Commercial Single-Team License',
        includedFiles: filesList,
        readme: `Thank you for purchasing ${title} on PixelMart. All source tokens, templates, and documentation are packaged inside this verified release manifest.`,
        generatedAt: new Date().toISOString(),
      },
      null,
      2
    );
    fs.writeFileSync(filePath, payload, 'utf8');
  }
  return fs.statSync(filePath).size;
}

async function seedInitialCatalogIfEmpty(db: Db): Promise<void> {
  const existingCategories = await db.collection('categories').countDocuments();
  if (existingCategories > 0) return;

  const now = new Date();
  const categories = [
    { name: 'UI Kits', slug: 'ui-kits', description: 'Production Figma and React interface libraries for modern SaaS products.', iconName: 'LayoutGrid' },
    { name: 'Design Systems', slug: 'design-systems', description: 'Tokenized component architectures, variables, and multi-brand foundations.', iconName: 'Layers' },
    { name: 'Website Templates', slug: 'website-templates', description: 'Responsive agency, portfolio, and startup landing templates.', iconName: 'Globe' },
    { name: '3D & Icon Packs', slug: 'icon-packs', description: 'Consistent vector icon families and matte studio 3D UI illustrations.', iconName: 'Box' },
    { name: 'Code Starters', slug: 'code-starters', description: 'Full-stack TypeScript boilerplates, dashboards, and authentication kits.', iconName: 'Code2' },
    { name: 'Typography & Fonts', slug: 'typography', description: 'Editorial display families and technical monospace typefaces.', iconName: 'Type' },
  ];

  await db.collection('categories').insertMany(
    categories.map((c) => ({ ...c, createdAt: now, updatedAt: now }))
  );

  // Create verified studio creators in users collection (without login password hashes; real users register via Better Auth)
  const creatorSeeds = [
    {
      _id: new ObjectId(),
      name: 'Elena Rostova',
      email: 'elena@ateliergrid.studio',
      image: null,
      role: 'seller',
      isBlocked: false,
      isVerifiedSeller: true,
      storeName: 'Atelier Grid Studio',
      storeBio: 'Architectural Figma design systems and enterprise SaaS interface libraries built for engineering teams.',
      wishlist: [],
      createdAt: new Date(now.getTime() - 120 * 86400000),
      updatedAt: now,
    },
    {
      _id: new ObjectId(),
      name: 'Marcus Chen',
      email: 'marcus@kinetiklabs.dev',
      image: null,
      role: 'seller',
      isBlocked: false,
      isVerifiedSeller: true,
      storeName: 'Kinetik Labs',
      storeBio: 'Full-stack React, TypeScript, and Express production starter kits crafted with strict accessibility.',
      wishlist: [],
      createdAt: new Date(now.getTime() - 95 * 86400000),
      updatedAt: now,
    },
    {
      _id: new ObjectId(),
      name: 'Nadia Al-Mansoor',
      email: 'nadia@formacraft.co',
      image: null,
      role: 'seller',
      isBlocked: false,
      isVerifiedSeller: true,
      storeName: 'FormaCraft Foundry',
      storeBio: 'Tactile 3D icon collections, isometric studio illustrations, and geometric brand assets.',
      wishlist: [],
      createdAt: new Date(now.getTime() - 80 * 86400000),
      updatedAt: now,
    },
    {
      _id: new ObjectId(),
      name: 'Jonas Lindholm',
      email: 'jonas@nordicweb.io',
      image: null,
      role: 'seller',
      isBlocked: false,
      isVerifiedSeller: true,
      storeName: 'NordicWeb Templates',
      storeBio: 'Minimalist portfolio, agency, and editorial web templates designed for fast conversion.',
      wishlist: [],
      createdAt: new Date(now.getTime() - 60 * 86400000),
      updatedAt: now,
    },
  ];

  await db.collection('users').insertMany(creatorSeeds);

  const buyerSeeds = [
    {
      _id: new ObjectId(),
      name: 'Hannah Brooks',
      email: 'hannah@verveproduct.com',
      image: null,
      role: 'buyer',
      isBlocked: false,
      isVerifiedSeller: false,
      wishlist: [],
      createdAt: new Date(now.getTime() - 40 * 86400000),
      updatedAt: now,
    },
    {
      _id: new ObjectId(),
      name: 'Devon Patel',
      email: 'devon@clearstack.io',
      image: null,
      role: 'buyer',
      isBlocked: false,
      isVerifiedSeller: false,
      wishlist: [],
      createdAt: new Date(now.getTime() - 32 * 86400000),
      updatedAt: now,
    },
    {
      _id: new ObjectId(),
      name: 'Claire Moreau',
      email: 'claire@studiohelix.fr',
      image: null,
      role: 'buyer',
      isBlocked: false,
      isVerifiedSeller: false,
      wishlist: [],
      createdAt: new Date(now.getTime() - 25 * 86400000),
      updatedAt: now,
    },
    {
      _id: new ObjectId(),
      name: 'Tariq Hassan',
      email: 'tariq@northstarhq.com',
      image: null,
      role: 'buyer',
      isBlocked: false,
      isVerifiedSeller: false,
      wishlist: [],
      createdAt: new Date(now.getTime() - 18 * 86400000),
      updatedAt: now,
    },
  ];

  await db.collection('users').insertMany(buyerSeeds);

  const IMG_SAAS = '/src/assets/images/product_saas_uikit_1797525489341.jpg';
  const IMG_DS = '/src/assets/images/product_design_system_1797525491755.jpg';
  const IMG_3D = '/src/assets/images/product_3d_icon_pack_1797525491021.jpg';
  const IMG_TEMPLATE = '/src/assets/images/product_framer_template_1797525491485.jpg';
  const IMG_CODE = '/src/assets/images/product_code_starter_1797525492438.jpg';
  const IMG_HERO = '/src/assets/images/hero_marketplace_showcase_1797525489014.jpg';

  const productDefs = [
    {
      seller: creatorSeeds[0],
      title: 'MetricFlow Enterprise SaaS UI Kit',
      slug: 'metricflow-enterprise-saas-ui-kit',
      categorySlug: 'ui-kits',
      categoryName: 'UI Kits',
      shortDescription: '420+ auto-layout Figma screens, data tables, billing views, and chart components for B2B analytics platforms.',
      fullDescription:
        'MetricFlow is engineered for product teams building data-dense SaaS applications. Includes 420+ fully responsive Figma screens, interactive component variants, multi-tier billing pages, role management tables, and WCAG AA verified color tokens ready to hand off to React and Tailwind teams.',
      thumbnailUrl: IMG_SAAS,
      previewImages: [IMG_SAAS, IMG_DS, IMG_HERO],
      fileType: 'FIGMA',
      fileSize: '84.2 MB',
      storageKey: 'metricflow-saas-uikit-v2.json',
      regularPrice: 79,
      discountPrice: 59,
      tags: ['saas', 'dashboard', 'figma', 'analytics', 'b2b'],
      totalSales: 318,
      averageRating: 4.9,
      reviewCount: 2,
      daysAgo: 28,
    },
    {
      seller: creatorSeeds[0],
      title: 'Monolith Tokenized Design System',
      slug: 'monolith-tokenized-design-system',
      categorySlug: 'design-systems',
      categoryName: 'Design Systems',
      shortDescription: 'Multi-brand Figma variables, semantic design tokens, and accessible component specs with JSON export.',
      fullDescription:
        'Monolith gives design and frontend teams a single source of truth. Built with native Figma Variables, 1,200+ atomic and composite components, strict 4px spatial rhythm, and W3C Design Token JSON bundles ready for Tailwind CSS v4.',
      thumbnailUrl: IMG_DS,
      previewImages: [IMG_DS, IMG_HERO, IMG_SAAS],
      fileType: 'FIGMA + JSON',
      fileSize: '112.5 MB',
      storageKey: 'monolith-design-system-v3.json',
      regularPrice: 129,
      discountPrice: 99,
      tags: ['design-system', 'tokens', 'variables', 'figma', 'tailwind'],
      totalSales: 264,
      averageRating: 5.0,
      reviewCount: 1,
      daysAgo: 21,
    },
    {
      seller: creatorSeeds[2],
      title: 'Travertine 3D Matte UI Icon Collection',
      slug: 'travertine-3d-matte-ui-icon-collection',
      categorySlug: 'icon-packs',
      categoryName: '3D & Icon Packs',
      shortDescription: '160 tactile matte ceramic and anodized aluminum 3D interface icons rendered at 4K transparent PNG + Blender sources.',
      fullDescription:
        'Stand out from flat icon clichés with 160 bespoke isometric 3D icons sculpted in Blender with clean matte clay and brushed metal shaders. Delivered as 4K transparent PNGs, WebP assets, and editable .blend source scenes.',
      thumbnailUrl: IMG_3D,
      previewImages: [IMG_3D, IMG_DS],
      fileType: 'BLEND + PNG',
      fileSize: '340.0 MB',
      storageKey: 'travertine-3d-icons-pack.json',
      regularPrice: 54,
      discountPrice: 39,
      tags: ['3d-icons', 'blender', 'isometric', 'png', 'ui-assets'],
      totalSales: 412,
      averageRating: 4.8,
      reviewCount: 1,
      daysAgo: 17,
    },
    {
      seller: creatorSeeds[3],
      title: 'Nexus Editorial Agency Website Template',
      slug: 'nexus-editorial-agency-website-template',
      categorySlug: 'website-templates',
      categoryName: 'Website Templates',
      shortDescription: 'High-conversion React + Tailwind agency and creative studio template with case studies and smooth transitions.',
      fullDescription:
        'Nexus combines Swiss editorial typography with clean grid proportions for studios, consultancies, and product agencies. Includes 14 responsive page layouts, CMS-ready case study views, and Framer Motion transitions.',
      thumbnailUrl: IMG_TEMPLATE,
      previewImages: [IMG_TEMPLATE, IMG_HERO],
      fileType: 'REACT + TS',
      fileSize: '18.4 MB',
      storageKey: 'nexus-agency-template.json',
      regularPrice: 69,
      discountPrice: null,
      tags: ['agency', 'portfolio', 'template', 'react', 'editorial'],
      totalSales: 189,
      averageRating: 4.9,
      reviewCount: 1,
      daysAgo: 12,
    },
    {
      seller: creatorSeeds[1],
      title: 'StackStarter Full-Stack SaaS Boilerplate',
      slug: 'stackstarter-fullstack-saas-boilerplate',
      categorySlug: 'code-starters',
      categoryName: 'Code Starters',
      shortDescription: 'TypeScript React + Express + MongoDB + Stripe billing starter with RBAC authentication and admin analytics.',
      fullDescription:
        'Ship your commercial web application in days instead of months. StackStarter provides cleanly architected TypeScript modules for role-based auth, Stripe subscriptions, transactional webhooks, and accessible dashboard tables.',
      thumbnailUrl: IMG_CODE,
      previewImages: [IMG_CODE, IMG_SAAS],
      fileType: 'ZIP (TS)',
      fileSize: '12.6 MB',
      storageKey: 'stackstarter-saas-kit.json',
      regularPrice: 149,
      discountPrice: 119,
      tags: ['boilerplate', 'typescript', 'express', 'mongodb', 'stripe'],
      totalSales: 275,
      averageRating: 5.0,
      reviewCount: 1,
      daysAgo: 9,
    },
    {
      seller: creatorSeeds[0],
      title: 'Lumina Multi-Workspace UI Foundations',
      slug: 'lumina-multi-workspace-ui-foundations',
      categorySlug: 'ui-kits',
      categoryName: 'UI Kits',
      shortDescription: 'Workspace navigation, command palettes, kanban boards, and onboarding flows crafted for developer tools.',
      fullDescription:
        'Inspired by precision developer software, Lumina gives product designers 180+ ready-to-prototype screens covering command menus, keyboard shortcut overlays, permissions matrices, and real-time collaborative views.',
      thumbnailUrl: IMG_HERO,
      previewImages: [IMG_HERO, IMG_SAAS, IMG_DS],
      fileType: 'FIGMA',
      fileSize: '62.8 MB',
      storageKey: 'lumina-workspace-ui.json',
      regularPrice: 64,
      discountPrice: 49,
      tags: ['developer-tools', 'workspace', 'command-palette', 'figma', 'ui-kit'],
      totalSales: 154,
      averageRating: 4.8,
      reviewCount: 0,
      daysAgo: 6,
    },
    {
      seller: creatorSeeds[3],
      title: 'Architype Variable Display & Mono Font Pairing',
      slug: 'architype-variable-display-mono-pairing',
      categorySlug: 'typography',
      categoryName: 'Typography & Fonts',
      shortDescription: 'Geometric neo-grotesque display family paired with tabular technical monospace in WOFF2, OTF, and variable TTF.',
      fullDescription:
        'Purpose-built for financial interfaces, dashboards, and editorial landing pages. Includes 9 upright weights, crisp tabular figures, slashed zeros, and full desktop + webfont commercial licensing.',
      thumbnailUrl: IMG_DS,
      previewImages: [IMG_DS, IMG_TEMPLATE],
      fileType: 'OTF + WOFF2',
      fileSize: '8.9 MB',
      storageKey: 'architype-font-bundle.json',
      regularPrice: 45,
      discountPrice: 35,
      tags: ['typography', 'fonts', 'monospace', 'variable-font', 'branding'],
      totalSales: 96,
      averageRating: 4.7,
      reviewCount: 0,
      daysAgo: 4,
    },
    {
      seller: creatorSeeds[1],
      title: 'PulseBoard React Recharts Analytics Kit',
      slug: 'pulseboard-react-recharts-analytics-kit',
      categorySlug: 'code-starters',
      categoryName: 'Code Starters',
      shortDescription: '35 production React + Tailwind + Recharts financial, cohort, and funnel visualizations with TypeScript types.',
      fullDescription:
        'Drop-in analytical visualizations with accessible tooltips, tabular numeric axes, CSV export hooks, and responsive container sizing designed for executive SaaS dashboards.',
      thumbnailUrl: IMG_SAAS,
      previewImages: [IMG_SAAS, IMG_CODE],
      fileType: 'ZIP (TSX)',
      fileSize: '6.4 MB',
      storageKey: 'pulseboard-recharts-kit.json',
      regularPrice: 59,
      discountPrice: 44,
      tags: ['recharts', 'charts', 'react', 'analytics', 'dashboard'],
      totalSales: 132,
      averageRating: 4.9,
      reviewCount: 0,
      daysAgo: 2,
    },
  ];

  const insertedProducts = productDefs.map((p) => {
    const sizeBytes = ensurePrivateStarterArtifact(p.storageKey, p.title, p.categoryName, [
      `${p.slug}-source.${p.fileType.toLowerCase().includes('figma') ? 'fig' : 'zip'}`,
      'LICENSE.txt',
      'CHANGELOG.md',
      'documentation/getting-started.pdf',
    ]);
    const createdAt = new Date(now.getTime() - p.daysAgo * 86400000);
    return {
      _id: new ObjectId(),
      sellerId: String(p.seller._id),
      title: p.title,
      slug: p.slug,
      categorySlug: p.categorySlug,
      categoryName: p.categoryName,
      shortDescription: p.shortDescription,
      fullDescription: p.fullDescription,
      thumbnailUrl: p.thumbnailUrl,
      previewImages: p.previewImages,
      fileType: p.fileType,
      fileSize: p.fileSize,
      digitalFile: {
        storageKey: p.storageKey,
        originalName: `${p.slug}.json`,
        fileType: p.fileType,
        fileSizeBytes: sizeBytes,
        mimeType: 'application/json',
      },
      regularPrice: p.regularPrice,
      discountPrice: p.discountPrice,
      effectivePrice: p.discountPrice ?? p.regularPrice,
      tags: p.tags,
      status: 'approved',
      rejectionReason: null,
      totalSales: p.totalSales,
      averageRating: p.averageRating,
      reviewCount: p.reviewCount,
      createdAt,
      updatedAt: createdAt,
    };
  });

  await db.collection('products').insertMany(insertedProducts);

  // Seed verified historical paid orders & reviews so Customer Reviews and analytics have real DB records immediately
  const seedReviewConfigs = [
    {
      product: insertedProducts[0],
      buyer: buyerSeeds[0],
      rating: 5,
      comment:
        'Cut our B2B analytics redesign from six weeks down to nine days. Every table state, empty state, and token naming convention matched our Tailwind setup cleanly.',
      daysAgo: 20,
    },
    {
      product: insertedProducts[0],
      buyer: buyerSeeds[1],
      rating: 5,
      comment:
        'The billing and permissions screens alone justified the price. Zero messy layers—engineers could inspect spacing directly without guesswork.',
      daysAgo: 15,
    },
    {
      product: insertedProducts[1],
      buyer: buyerSeeds[2],
      rating: 5,
      comment:
        'Best Figma Variables architecture I have purchased. Exporting semantic tokens straight into our Tailwind v4 theme worked on the first try.',
      daysAgo: 13,
    },
    {
      product: insertedProducts[2],
      buyer: buyerSeeds[3],
      rating: 5,
      comment:
        'The ceramic and brushed aluminum textures look genuinely tactile on our landing page without feeling noisy or cartoonish.',
      daysAgo: 10,
    },
    {
      product: insertedProducts[3],
      buyer: buyerSeeds[0],
      rating: 5,
      comment:
        'Clean editorial proportions and super fast Lighthouse scores. Launched our studio refresh over a weekend.',
      daysAgo: 7,
    },
    {
      product: insertedProducts[4],
      buyer: buyerSeeds[1],
      rating: 5,
      comment:
        'The Express RBAC middleware and Stripe webhook idempotency saved us weeks of boilerplate debugging.',
      daysAgo: 5,
    },
  ];

  const orderDocs = [];
  const paymentDocs = [];
  const reviewDocs = [];

  for (let i = 0; i < seedReviewConfigs.length; i++) {
    const cfg = seedReviewConfigs[i];
    const orderId = new ObjectId();
    const ts = new Date(now.getTime() - cfg.daysAgo * 86400000);
    const price = cfg.product.effectivePrice;
    const commission = Number((price * 0.1).toFixed(2));
    const sellerNet = Number((price - commission).toFixed(2));
    const orderNumber = `PM-${String(1041 + i)}`;
    const txId = `pi_seed_verified_${1041 + i}`;

    orderDocs.push({
      _id: orderId,
      orderNumber,
      buyerId: String(cfg.buyer._id),
      buyerName: cfg.buyer.name,
      buyerEmail: cfg.buyer.email,
      items: [
        {
          productId: String(cfg.product._id),
          productSlug: cfg.product.slug,
          sellerId: cfg.product.sellerId,
          title: cfg.product.title,
          thumbnailUrl: cfg.product.thumbnailUrl,
          fileType: cfg.product.fileType,
          fileSize: cfg.product.fileSize,
          unitPrice: price,
          commissionAmount: commission,
          sellerNetAmount: sellerNet,
          downloadedAt: ts,
        },
      ],
      couponCode: null,
      discountAmount: 0,
      subtotal: price,
      totalAmount: price,
      paymentStatus: 'paid',
      stripeSessionId: `cs_seed_verified_${1041 + i}`,
      transactionId: txId,
      createdAt: ts,
      updatedAt: ts,
    });

    paymentDocs.push({
      _id: new ObjectId(),
      transactionId: txId,
      orderId: String(orderId),
      orderNumber,
      buyerId: String(cfg.buyer._id),
      buyerName: cfg.buyer.name,
      buyerEmail: cfg.buyer.email,
      gateway: 'stripe',
      amount: price,
      currency: 'USD',
      status: 'succeeded',
      validatedAt: ts,
      rawEventId: `evt_seed_${1041 + i}`,
      createdAt: ts,
      updatedAt: ts,
    });

    reviewDocs.push({
      _id: new ObjectId(),
      productId: String(cfg.product._id),
      buyerId: String(cfg.buyer._id),
      buyerName: cfg.buyer.name,
      buyerImage: cfg.buyer.image,
      orderId: String(orderId),
      rating: cfg.rating,
      comment: cfg.comment,
      isRemoved: false,
      moderationReason: null,
      moderatedBy: null,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  await db.collection('orders').insertMany(orderDocs);
  await db.collection('payments').insertMany(paymentDocs);
  await db.collection('reviews').insertMany(reviewDocs);

  await db.collection('coupons').insertMany([
    {
      _id: new ObjectId(),
      code: 'PIXEL20',
      discountType: 'percent',
      discountValue: 20,
      minOrderAmount: 40,
      maxUses: 500,
      usedCount: 14,
      expiresAt: new Date(now.getTime() + 180 * 86400000),
      isActive: true,
      createdBy: 'system',
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: new ObjectId(),
      code: 'LAUNCH10',
      discountType: 'fixed',
      discountValue: 10,
      minOrderAmount: 25,
      maxUses: 1000,
      usedCount: 38,
      expiresAt: new Date(now.getTime() + 180 * 86400000),
      isActive: true,
      createdBy: 'system',
      createdAt: now,
      updatedAt: now,
    },
  ]);
}
