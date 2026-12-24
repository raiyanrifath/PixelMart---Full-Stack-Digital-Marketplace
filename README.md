# PixelMart — Multi-Vendor Digital Product Marketplace

**Assignment ID:** `Assignment-10_CAT_0006`

PixelMart is a full-stack, multi-vendor digital product marketplace where independent creators publish UI kits, design systems, website templates, 3D icon packs, typography, and developer code starters while buyers discover, purchase via server-verified Stripe Checkout, download private digital archives, and leave verified buyer reviews.

---

## Key Features

- **Public Storefront & Faceted Discovery**: Complete 12-section homepage plus server-side search, category/price/rating/file-type filters, sorting, and pagination synced with URL query parameters.
- **Role-Based Access Control (Better Auth + MongoDB Adapter)**: Three authoritative roles (`buyer`, `seller`, `admin`) enforced on both React Router guards and Express middleware (`verifyToken`, `verifyBuyer`, `verifySeller`, `verifyAdmin`).
- **Buyer Dashboard (`/dashboard/buyer`)**: Real-time KPIs, paginated order history with transaction receipts, authorized private file downloads, verified review CRUD, Wishlist, and profile settings.
- **Seller Studio (`/dashboard/seller`)**: Become-a-Seller approval workflow, private digital product uploads (starting in `Pending` moderation), Recharts sales & 90% net earnings charts, sales ledger, and verified creator badges.
- **Admin Console (`/dashboard/admin`)**: MongoDB aggregation analytics, user role/block governance (with last-active-admin safeguard), seller application review, product moderation with required rejection reasons, order/payment audit logs, review moderation, and promo coupon management.
- **Server-Verified Stripe Checkout**: Server-side price calculation, coupon validation (`PIXEL20`, `LAUNCH10`), raw-body webhook signature verification, and idempotent order fulfillment.
- **Gemini AI Product Finder (`/ai-finder`)**: Powered by `@google/genai` Interactions API (`gemini-4-hydrogen`) on the Express backend, grounded strictly in live approved MongoDB products.

---

## Technology Stack

- **Frontend**: React 19, TypeScript, Vite 8, Tailwind CSS v4, React Router v7, Framer Motion, React Hook Form, Zod, Recharts, Lucide React
- **Backend**: Node.js, Express 4, TypeScript (`tsx`), Multer, CORS, Express Rate Limit
- **Database**: MongoDB Atlas (`mongodb` native driver + compound & text indexes + aggregation pipelines)
- **Authentication**: Better Auth (`better-auth`, `better-auth/adapters/mongodb`)
- **Payments**: Stripe (`stripe`)
- **AI**: Google Gemini Interactions API (`@google/genai`)

---

## How Express Verifies Better Auth Sessions (Challenge 4)

1. Better Auth is mounted at `/api/auth/*` on Express using `toNodeHandler(auth)` backed by `mongodbAdapter(db)`.
2. Every protected API route invokes `verifyToken` middleware (`server/middleware/auth.ts`), which calls `auth.api.getSession({ headers: fromNodeHeaders(req.headers) })`.
3. Missing, invalid, or expired sessions return structured `401` responses.
4. `verifyToken` queries MongoDB's `users` collection directly by the verified session user ID—never trusting client-supplied user IDs or roles—and returns `403` for blocked accounts.
5. Downstream guards (`verifyBuyer`, `verifySeller`, `verifyAdmin`) and per-resource ownership checks validate permissions before any mutation or private file stream.

---

## Environment Variables

Copy `.env.example` to `.env` and fill in these required server variables:

| Variable | Description |
| :--- | :--- |
| `MONGODB_URI` | MongoDB Atlas connection string |
| `BETTER_AUTH_SECRET` | Random 32+ byte secret for Better Auth sessions |
| `STRIPE_SECRET_KEY` | Stripe secret key (`sk_test_...` or `sk_live_...`) |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret (`whsec_...`) |
| `GEMINI_API_KEY` | Server-side Gemini API key for AI product recommendations |
| `APP_URL` | Hosted app origin URL (defaults to `http://localhost:3000` locally) |

---

## Installation & Running Locally

```bash
npm install
cp .env.example .env
# Add MONGODB_URI, STRIPE_SECRET_KEY, GEMINI_API_KEY, etc.
npm run dev
```

To promote an existing registered account to **Admin** securely from the CLI:

```bash
npm run promote-admin -- your-admin-email@example.com
```

Production build & start:

```bash
npm run build
npm start
```

---

## API Endpoint Reference

### Public & AI
- `GET /api/me` — Session hydration and capability status
- `GET /api/public/home` — Aggregated homepage sections (featured, trending, creators, reviews, categories)
- `GET /api/public/products` — Server-side search, filters (`category`, `minPrice`, `maxPrice`, `minRating`, `fileType`), sorting, and pagination
- `GET /api/public/products/:slugOrId` — Product details, verified reviews, and viewer ownership status
- `GET /api/public/sellers/:sellerId` — Public creator profile and approved catalog
- `POST /api/public/contact` — Submit support inquiry
- `POST /api/ai/recommendations` — Grounded Gemini AI product recommendations

### Buyer (`/api/buyer/*`, requires `verifyToken` + `verifyBuyer`)
- `GET /api/buyer/overview`, `GET /api/buyer/purchases`, `GET /api/buyer/downloads/:productId`
- `GET /api/buyer/reviews`, `POST /api/buyer/reviews/:productId`, `PATCH/DELETE /api/buyer/reviews/:reviewId`
- `GET /api/buyer/wishlist`, `POST /api/buyer/wishlist/:productId`
- `PATCH /api/buyer/profile`, `GET/POST /api/buyer/seller-application`

### Seller (`/api/seller/*`, requires `verifyToken` + `verifySeller`)
- `GET /api/seller/overview`, `GET/POST /api/seller/products`, `PATCH/DELETE /api/seller/products/:id`
- `GET /api/seller/sales`, `GET /api/seller/earnings`, `GET /api/seller/reviews`, `PATCH /api/seller/profile`

### Admin (`/api/admin/*`, requires `verifyToken` + `verifyAdmin`)
- `GET /api/admin/overview`, `GET/PATCH /api/admin/users/:userId`
- `GET/PATCH /api/admin/seller-applications/:id`
- `GET /api/admin/products`, `PATCH /api/admin/products/:id/status`, `DELETE /api/admin/products/:id`
- `GET /api/admin/orders`, `GET /api/admin/payments`, `GET/PATCH /api/admin/reviews/:id/moderate`
- `GET/POST/PATCH/DELETE /api/admin/coupons`

### Payments (`/api/payments/*`)
- `POST /api/payments/validate-coupon`
- `POST /api/payments/create-checkout-session`
- `POST /api/payments/verify-session`
- `POST /api/payments/cancel-order`
- `POST /api/payments/webhook` (Stripe raw-body signature verified)
