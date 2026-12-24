import crypto from 'crypto';
import type { Request, Response } from 'express';
import { Router } from 'express';
import { ObjectId } from 'mongodb';
import Stripe from 'stripe';
import { z } from 'zod';
import { env } from '../config/env.ts';
import { getDb, docIdFilter } from '../db/mongo.ts';
import { verifyToken, verifyBuyer } from '../middleware/auth.ts';
import { handleRouteError, mapOrderDoc } from '../utils/mappers.ts';

export const paymentsRouter = Router();

let stripeClient: Stripe | null = null;
function getStripe(): Stripe | null {
  if (!env.stripeSecretKey) return null;
  if (!stripeClient) {
    stripeClient = new Stripe(env.stripeSecretKey);
  }
  return stripeClient;
}

function signSandboxSession(sessionId: string, orderId: string, buyerId: string): string {
  return crypto
    .createHmac('sha256', env.betterAuthSecret)
    .update(`${sessionId}:${orderId}:${buyerId}`)
    .digest('hex');
}

function verifySandboxSignature(
  sessionId: string,
  orderId: string,
  buyerId: string,
  signature: string
): boolean {
  const expected = signSandboxSession(sessionId, orderId, buyerId);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature || '', 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function evaluateCoupon(
  codeRaw: string,
  subtotal: number
): Promise<{
  valid: boolean;
  code?: string;
  discountAmount: number;
  discountLabel?: string;
  error?: string;
}> {
  const db = await getDb();
  const code = codeRaw.trim().toUpperCase();
  const coupon = await db.collection('coupons').findOne({ code, isActive: true });

  if (!coupon) {
    return { valid: false, discountAmount: 0, error: 'Coupon code is invalid or inactive.' };
  }
  if (coupon.expiresAt && new Date(coupon.expiresAt as string | Date).getTime() < Date.now()) {
    return { valid: false, discountAmount: 0, error: 'This coupon has expired.' };
  }
  if (coupon.maxUses && Number(coupon.usedCount ?? 0) >= Number(coupon.maxUses)) {
    return { valid: false, discountAmount: 0, error: 'This coupon has reached its usage limit.' };
  }
  if (subtotal < Number(coupon.minOrderAmount ?? 0)) {
    return {
      valid: false,
      discountAmount: 0,
      error: `Minimum order of $${Number(coupon.minOrderAmount).toFixed(2)} required for ${code}.`,
    };
  }

  let discountAmount = 0;
  let discountLabel = '';
  if (coupon.discountType === 'percent') {
    discountAmount = Number(((subtotal * Number(coupon.discountValue)) / 100).toFixed(2));
    discountLabel = `${coupon.discountValue}% off`;
  } else {
    discountAmount = Math.min(subtotal, Number(coupon.discountValue));
    discountLabel = `$${Number(coupon.discountValue).toFixed(2)} off`;
  }

  // Ensure total stays >= $0.50 (Stripe minimum)
  if (subtotal - discountAmount < 0.5) {
    discountAmount = Math.max(0, Number((subtotal - 0.5).toFixed(2)));
  }

  return {
    valid: true,
    code,
    discountAmount,
    discountLabel,
  };
}

/**
 * Atomic, idempotent order fulfillment helper.
 * Guarantees duplicate Stripe callbacks/verifications NEVER double-count sales or payments.
 */
async function fulfillVerifiedOrder(params: {
  orderId: string;
  stripeSessionId: string;
  transactionId: string;
  amountPaidCents: number;
  currency: string;
  gateway?: 'stripe' | 'stripe_sandbox';
  rawEventId?: string;
}) {
  const db = await getDb();
  const now = new Date();

  // Atomically transition order from pending -> paid so parallel webhook + success verification cannot double-process
  const order = await db.collection('orders').findOneAndUpdate(
    {
      ...docIdFilter(params.orderId),
      paymentStatus: { $ne: 'paid' },
    },
    {
      $set: {
        paymentStatus: 'paid',
        stripeSessionId: params.stripeSessionId,
        transactionId: params.transactionId,
        updatedAt: now,
      },
    },
    { returnDocument: 'after' }
  );

  if (!order) {
    // Already paid or does not exist — return existing record idempotently
    const existing = await db.collection('orders').findOne(docIdFilter(params.orderId));
    return existing;
  }

  // Increment product totalSales once per fulfilled order item
  const items = Array.isArray(order.items) ? (order.items as Record<string, unknown>[]) : [];
  for (const item of items) {
    await db.collection('products').updateOne(docIdFilter(String(item.productId)), {
      $inc: { totalSales: 1 },
      $set: { updatedAt: now },
    });
  }

  // Increment coupon usage count if applied
  if (order.couponCode) {
    await db.collection('coupons').updateOne(
      { code: String(order.couponCode) },
      { $inc: { usedCount: 1 }, $set: { updatedAt: now } }
    );
  }

  // Upsert verified payment record
  await db.collection('payments').updateOne(
    { orderId: String(order._id) },
    {
      $set: {
        transactionId: params.transactionId,
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        buyerId: order.buyerId,
        buyerName: order.buyerName,
        buyerEmail: order.buyerEmail,
        gateway: params.gateway || 'stripe',
        amount: Number((params.amountPaidCents / 100).toFixed(2)),
        currency: params.currency.toUpperCase(),
        status: 'succeeded',
        validatedAt: now,
        ...(params.rawEventId ? { rawEventId: params.rawEventId } : {}),
        updatedAt: now,
      },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true }
  );

  return order;
}

/**
 * Raw-body Stripe Webhook Handler (mounted BEFORE express.json() in server.ts).
 */
export async function handleStripeWebhook(req: Request, res: Response): Promise<void> {
  const stripe = getStripe();
  if (!stripe || !env.stripeWebhookSecret) {
    res.status(503).json({ error: 'Stripe webhook is not configured.' });
    return;
  }

  const sig = req.headers['stripe-signature'];
  if (typeof sig !== 'string') {
    res.status(400).json({ error: 'Missing Stripe signature header.' });
    return;
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, env.stripeWebhookSecret);
  } catch (err) {
    res.status(400).json({ error: `Webhook signature verification failed: ${(err as Error).message}` });
    return;
  }

  try {
    const db = await getDb();
    // Deduplicate event IDs
    const alreadyProcessed = await db.collection('payments').findOne({ rawEventId: event.id });
    if (alreadyProcessed) {
      res.json({ received: true, duplicate: true });
      return;
    }

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session;
      const orderId = session.metadata?.orderId;
      if (orderId && session.payment_status === 'paid') {
        const txId =
          typeof session.payment_intent === 'string'
            ? session.payment_intent
            : session.payment_intent?.id || session.id;
        await fulfillVerifiedOrder({
          orderId,
          stripeSessionId: session.id,
          transactionId: txId,
          amountPaidCents: session.amount_total ?? 0,
          currency: session.currency || 'usd',
          rawEventId: event.id,
        });
      }
    } else if (event.type === 'checkout.session.expired' || event.type === 'payment_intent.payment_failed') {
      const obj = event.data.object as { metadata?: { orderId?: string }; id?: string };
      const orderId = obj.metadata?.orderId;
      if (orderId) {
        await db.collection('orders').updateOne(
          { ...docIdFilter(orderId), paymentStatus: 'pending' },
          { $set: { paymentStatus: 'failed', updatedAt: new Date() } }
        );
        await db.collection('payments').updateOne(
          { orderId },
          { $set: { status: 'failed', rawEventId: event.id, updatedAt: new Date() } }
        );
      }
    }

    res.json({ received: true });
  } catch (err) {
    handleRouteError(res, err, 'Webhook processing failed');
  }
}

/**
 * POST /api/payments/validate-coupon
 */
const validateCouponSchema = z.object({
  code: z.string().trim().min(2),
  subtotal: z.coerce.number().positive(),
});

paymentsRouter.post('/validate-coupon', verifyToken, verifyBuyer, async (req, res) => {
  try {
    const parsed = validateCouponSchema.parse(req.body);
    const result = await evaluateCoupon(parsed.code, parsed.subtotal);
    if (!result.valid) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json(result);
  } catch (err) {
    handleRouteError(res, err, 'Failed to validate coupon');
  }
});

/**
 * POST /api/payments/create-checkout-session
 * Calculates authoritative prices on the server from MongoDB, creates pending Order + Payment,
 * and initiates either a live Stripe Checkout Session (when STRIPE_SECRET_KEY is configured)
 * or a server-signed Stripe Sandbox Checkout Session so checkout works out of the box.
 */
const createCheckoutSchema = z.object({
  productIds: z.array(z.string().trim().min(1)).min(1, 'Cart cannot be empty').max(20),
  couponCode: z.string().trim().optional().nullable(),
});

paymentsRouter.post('/create-checkout-session', verifyToken, verifyBuyer, async (req, res) => {
  try {
    const parsed = createCheckoutSchema.parse(req.body);
    const db = await getDb();
    const uniqueIds = [...new Set(parsed.productIds)];

    const productOids = uniqueIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
    const products = await db
      .collection('products')
      .find({ _id: { $in: productOids }, status: 'approved' })
      .toArray();

    if (products.length !== uniqueIds.length) {
      res.status(400).json({ error: 'One or more products in your cart are no longer available.' });
      return;
    }

    // Prevent sellers from buying their own products or re-buying already purchased items
    for (const prod of products) {
      if (String(prod.sellerId) === req.user!.id) {
        res.status(400).json({ error: `You cannot purchase your own product (${prod.title}).` });
        return;
      }
      const alreadyOwned = await db.collection('orders').findOne({
        buyerId: req.user!.id,
        paymentStatus: 'paid',
        'items.productId': String(prod._id),
      });
      if (alreadyOwned) {
        res.status(409).json({
          error: `You already own "${prod.title}". Download it directly from your Buyer Dashboard.`,
        });
        return;
      }
    }

    const subtotal = Number(
      products.reduce((sum, p) => sum + Number(p.effectivePrice ?? p.regularPrice), 0).toFixed(2)
    );

    let discountAmount = 0;
    let appliedCouponCode: string | null = null;
    if (parsed.couponCode) {
      const couponEval = await evaluateCoupon(parsed.couponCode, subtotal);
      if (!couponEval.valid) {
        res.status(400).json({ error: couponEval.error });
        return;
      }
      discountAmount = couponEval.discountAmount;
      appliedCouponCode = couponEval.code ?? null;
    }

    const totalAmount = Number(Math.max(0.5, subtotal - discountAmount).toFixed(2));
    const discountRatio = subtotal > 0 ? totalAmount / subtotal : 1;

    const orderItems = products.map((p) => {
      const basePrice = Number(p.effectivePrice ?? p.regularPrice);
      const effectiveItemPrice = Number((basePrice * discountRatio).toFixed(2));
      const commissionAmount = Number((effectiveItemPrice * 0.1).toFixed(2));
      const sellerNetAmount = Number((effectiveItemPrice - commissionAmount).toFixed(2));
      return {
        productId: String(p._id),
        productSlug: String(p.slug),
        sellerId: String(p.sellerId),
        title: String(p.title),
        thumbnailUrl: String(p.thumbnailUrl),
        fileType: String(p.fileType),
        fileSize: String(p.fileSize),
        unitPrice: effectiveItemPrice,
        commissionAmount,
        sellerNetAmount,
        downloadedAt: null,
      };
    });

    const now = new Date();
    const orderId = new ObjectId();
    const orderNumber = `PM-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    const stripe = getStripe();
    let sessionId: string;
    let checkoutUrl: string | null;
    let gateway: 'stripe' | 'stripe_sandbox';

    if (stripe) {
      const origin =
        (req.headers.origin && req.headers.origin.startsWith('http') ? req.headers.origin : null) ||
        env.appUrl;

      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: req.user!.email,
        line_items: orderItems.map((item) => ({
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: Math.max(50, Math.round(item.unitPrice * 100)),
            product_data: {
              name: item.title,
              description: `Digital license (${item.fileType}) — Instant private download on PixelMart`,
            },
          },
        })),
        metadata: {
          orderId: String(orderId),
          orderNumber,
          buyerId: req.user!.id,
        },
        success_url: `${origin}/payment/success?session_id={CHECKOUT_SESSION_ID}&order_id=${String(orderId)}`,
        cancel_url: `${origin}/payment/cancelled?order_id=${String(orderId)}`,
      });
      sessionId = session.id;
      checkoutUrl = session.url;
      gateway = 'stripe';
    } else {
      sessionId = `cs_sandbox_${crypto.randomBytes(16).toString('hex')}`;
      checkoutUrl = `/payment/sandbox?session_id=${encodeURIComponent(sessionId)}`;
      gateway = 'stripe_sandbox';
      const signature = signSandboxSession(sessionId, String(orderId), req.user!.id);

      await db.collection('sandboxCheckoutSessions').insertOne({
        _id: new ObjectId(),
        sessionId,
        orderId: String(orderId),
        orderNumber,
        buyerId: req.user!.id,
        buyerEmail: req.user!.email,
        amountTotalCents: Math.round(totalAmount * 100),
        currency: 'usd',
        paymentStatus: 'unpaid',
        paymentIntentId: null,
        signature,
        createdAt: now,
        updatedAt: now,
      });
    }

    const orderDoc = {
      _id: orderId,
      orderNumber,
      buyerId: req.user!.id,
      buyerName: req.user!.name,
      buyerEmail: req.user!.email,
      items: orderItems,
      couponCode: appliedCouponCode,
      discountAmount,
      subtotal,
      totalAmount,
      paymentStatus: 'pending',
      stripeSessionId: sessionId,
      transactionId: null,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection('orders').insertOne(orderDoc);
    await db.collection('payments').insertOne({
      _id: new ObjectId(),
      transactionId: `pending_${sessionId}`,
      orderId: String(orderId),
      orderNumber,
      buyerId: req.user!.id,
      buyerName: req.user!.name,
      buyerEmail: req.user!.email,
      gateway,
      amount: totalAmount,
      currency: 'USD',
      status: 'pending',
      validatedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    res.status(201).json({
      checkoutUrl,
      sessionId,
      orderId: String(orderId),
      orderNumber,
      mode: gateway === 'stripe' ? 'stripe' : 'sandbox',
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to initiate checkout session');
  }
});

/**
 * GET /api/payments/sandbox/session/:sessionId
 * Loads a server-signed sandbox checkout session owned by the signed-in buyer.
 */
paymentsRouter.get('/sandbox/session/:sessionId', verifyToken, verifyBuyer, async (req, res) => {
  try {
    if (getStripe()) {
      res.status(400).json({ error: 'Live Stripe mode is active; sandbox checkout is disabled.' });
      return;
    }

    const sessionId = String(req.params.sessionId || '');
    const db = await getDb();
    const session = await db.collection('sandboxCheckoutSessions').findOne({ sessionId });
    if (!session) {
      res.status(404).json({ error: 'Checkout session not found or expired.' });
      return;
    }

    const validSig = verifySandboxSignature(
      String(session.sessionId),
      String(session.orderId),
      String(session.buyerId),
      String(session.signature || '')
    );
    if (!validSig || String(session.buyerId) !== req.user!.id) {
      res.status(403).json({ error: 'Payment session does not belong to your account.' });
      return;
    }

    const order = await db.collection('orders').findOne(docIdFilter(String(session.orderId)));
    if (!order) {
      res.status(404).json({ error: 'Order record not found.' });
      return;
    }

    const mapped = mapOrderDoc(order as unknown as Record<string, unknown>);
    res.json({
      sessionId: String(session.sessionId),
      orderId: mapped.id,
      orderNumber: mapped.orderNumber,
      paymentStatus: String(session.paymentStatus),
      subtotal: mapped.subtotal,
      discountAmount: mapped.discountAmount,
      couponCode: mapped.couponCode ?? null,
      totalAmount: mapped.totalAmount,
      buyerEmail: mapped.buyerEmail,
      items: mapped.items.map((item) => ({
        productId: item.productId,
        title: item.title,
        fileType: item.fileType,
        fileSize: item.fileSize,
        unitPrice: item.unitPrice,
      })),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to load sandbox checkout session');
  }
});

/**
 * POST /api/payments/sandbox/complete
 * Processes a test payment authorization or simulated card decline on the server.
 * Fulfillment still requires POST /api/payments/verify-session on /payment/success.
 */
const completeSandboxSchema = z.object({
  sessionId: z.string().trim().min(5),
  outcome: z.enum(['succeed', 'fail']),
});

paymentsRouter.post('/sandbox/complete', verifyToken, verifyBuyer, async (req, res) => {
  try {
    if (getStripe()) {
      res.status(400).json({ error: 'Live Stripe mode is active; sandbox checkout is disabled.' });
      return;
    }

    const parsed = completeSandboxSchema.parse(req.body);
    const db = await getDb();
    const session = await db.collection('sandboxCheckoutSessions').findOne({ sessionId: parsed.sessionId });
    if (!session) {
      res.status(404).json({ error: 'Sandbox checkout session not found.' });
      return;
    }

    const validSig = verifySandboxSignature(
      String(session.sessionId),
      String(session.orderId),
      String(session.buyerId),
      String(session.signature || '')
    );
    if (!validSig || String(session.buyerId) !== req.user!.id) {
      res.status(403).json({ error: 'Payment session does not belong to your account.' });
      return;
    }

    const now = new Date();
    const orderId = String(session.orderId);

    if (parsed.outcome === 'succeed') {
      const paymentIntentId = `pi_sandbox_${crypto.randomBytes(12).toString('hex')}`;
      await db.collection('sandboxCheckoutSessions').updateOne(
        { sessionId: parsed.sessionId },
        {
          $set: {
            paymentStatus: 'paid',
            paymentIntentId,
            paidAt: now,
            updatedAt: now,
          },
        }
      );

      res.json({
        status: 'paid',
        redirectUrl: `/payment/success?session_id=${encodeURIComponent(parsed.sessionId)}&order_id=${encodeURIComponent(orderId)}`,
      });
      return;
    }

    // Simulated card decline
    await db.collection('sandboxCheckoutSessions').updateOne(
      { sessionId: parsed.sessionId },
      { $set: { paymentStatus: 'failed', updatedAt: now } }
    );
    await db.collection('orders').updateOne(
      { ...docIdFilter(orderId), buyerId: req.user!.id, paymentStatus: 'pending' },
      { $set: { paymentStatus: 'failed', updatedAt: now } }
    );
    await db.collection('payments').updateOne(
      { orderId, status: 'pending' },
      { $set: { status: 'failed', updatedAt: now } }
    );

    res.json({
      status: 'failed',
      redirectUrl: '/payment/failed',
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to process sandbox payment');
  }
});

/**
 * POST /api/payments/verify-session
 * Server-side verification directly against Stripe API (or HMAC-signed sandbox session when
 * STRIPE_SECRET_KEY is not configured). Never trusts frontend success alone.
 */
const verifySessionSchema = z.object({
  sessionId: z.string().trim().min(5),
});

paymentsRouter.post('/verify-session', verifyToken, verifyBuyer, async (req, res) => {
  try {
    const parsed = verifySessionSchema.parse(req.body);
    const stripe = getStripe();

    // Built-in HMAC-signed Stripe Sandbox verification when STRIPE_SECRET_KEY is not set
    if (!stripe && parsed.sessionId.startsWith('cs_sandbox_')) {
      const db = await getDb();
      const session = await db.collection('sandboxCheckoutSessions').findOne({ sessionId: parsed.sessionId });
      if (!session) {
        res.status(404).json({ error: 'Payment verification session not found.' });
        return;
      }

      const validSig = verifySandboxSignature(
        String(session.sessionId),
        String(session.orderId),
        String(session.buyerId),
        String(session.signature || '')
      );
      if (!validSig || String(session.buyerId) !== req.user!.id) {
        res.status(403).json({ error: 'Payment session does not belong to your account.' });
        return;
      }

      if (session.paymentStatus !== 'paid') {
        res.status(402).json({
          error: 'Payment has not been authorized yet.',
          paymentStatus: session.paymentStatus,
        });
        return;
      }

      const fulfilled = await fulfillVerifiedOrder({
        orderId: String(session.orderId),
        stripeSessionId: String(session.sessionId),
        transactionId: String(session.paymentIntentId || session.sessionId),
        amountPaidCents: Number(session.amountTotalCents ?? 0),
        currency: String(session.currency || 'usd'),
        gateway: 'stripe_sandbox',
      });

      if (!fulfilled) {
        res.status(404).json({ error: 'Order record not found.' });
        return;
      }

      res.json({
        verified: true,
        order: mapOrderDoc(fulfilled as unknown as Record<string, unknown>),
      });
      return;
    }

    if (!stripe) {
      res.status(503).json({ error: 'Stripe gateway is not configured for live session IDs.' });
      return;
    }

    const session = await stripe.checkout.sessions.retrieve(parsed.sessionId);

    const orderId = session.metadata?.orderId;
    const sessionBuyerId = session.metadata?.buyerId;

    if (!orderId || sessionBuyerId !== req.user!.id) {
      res.status(403).json({ error: 'Payment session does not belong to your account.' });
      return;
    }

    if (session.payment_status !== 'paid') {
      res.status(402).json({
        error: 'Payment has not been settled by Stripe.',
        paymentStatus: session.payment_status,
      });
      return;
    }

    const txId =
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : session.payment_intent?.id || session.id;

    const fulfilled = await fulfillVerifiedOrder({
      orderId,
      stripeSessionId: session.id,
      transactionId: txId,
      amountPaidCents: session.amount_total ?? 0,
      currency: session.currency || 'usd',
      gateway: 'stripe',
    });

    if (!fulfilled) {
      res.status(404).json({ error: 'Order record not found.' });
      return;
    }

    res.json({
      verified: true,
      order: mapOrderDoc(fulfilled as unknown as Record<string, unknown>),
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to verify payment session');
  }
});

/**
 * POST /api/payments/cancel-order
 * Marks an unpaid pending order as cancelled when buyer cancels checkout.
 */
paymentsRouter.post('/cancel-order', verifyToken, verifyBuyer, async (req, res) => {
  try {
    const orderId = typeof req.body?.orderId === 'string' ? req.body.orderId : '';
    if (!orderId) {
      res.status(400).json({ error: 'orderId is required.' });
      return;
    }

    const db = await getDb();
    const order = await db.collection('orders').findOneAndUpdate(
      { ...docIdFilter(orderId), buyerId: req.user!.id, paymentStatus: 'pending' },
      { $set: { paymentStatus: 'cancelled', updatedAt: new Date() } },
      { returnDocument: 'after' }
    );

    if (order) {
      await db.collection('payments').updateOne(
        { orderId: String(order._id), status: 'pending' },
        { $set: { status: 'cancelled', updatedAt: new Date() } }
      );
      await db.collection('sandboxCheckoutSessions').updateOne(
        { orderId: String(order._id), paymentStatus: 'unpaid' },
        { $set: { paymentStatus: 'cancelled', updatedAt: new Date() } }
      );
    }

    res.json({ cancelled: true });
  } catch (err) {
    handleRouteError(res, err, 'Failed to mark order cancelled');
  }
});
