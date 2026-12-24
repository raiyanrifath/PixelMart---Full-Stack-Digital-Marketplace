import { Router } from 'express';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { env } from '../config/env.ts';
import { getDb } from '../db/mongo.ts';
import { attachSellersToProducts, handleRouteError } from '../utils/mappers.ts';

export const aiRouter = Router();

const recommendationRequestSchema = z.object({
  query: z.string().trim().min(4, 'Describe what digital product you need (at least 4 characters)').max(600),
  maxBudget: z.coerce.number().positive().optional(),
  categorySlug: z.string().trim().optional(),
});

/**
 * POST /api/ai/recommendations
 * Mandatory AI Integration via Express backend using @google/genai Interactions API
 * (`gemini-4-hydrogen`). Grounded 100% in real approved MongoDB marketplace products.
 */
aiRouter.post('/recommendations', async (req, res) => {
  try {
    const parsed = recommendationRequestSchema.parse(req.body);

    if (!env.geminiApiKey) {
      res.status(503).json({
        error: 'Gemini AI API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
        code: 'AI_KEY_MISSING',
      });
      return;
    }

    const db = await getDb();
    const filter: Record<string, unknown> = { status: 'approved' };
    if (parsed.categorySlug && parsed.categorySlug !== 'all') {
      filter.categorySlug = parsed.categorySlug;
    }
    if (parsed.maxBudget) {
      filter.effectivePrice = { $lte: parsed.maxBudget };
    }

    const catalogDocs = await db
      .collection('products')
      .find(filter)
      .sort({ totalSales: -1, averageRating: -1 })
      .limit(30)
      .toArray();

    if (catalogDocs.length === 0) {
      res.json({
        query: parsed.query,
        summary: 'No approved products currently match your budget or category filter. Try broadening your criteria.',
        recommendations: [],
      });
      return;
    }

    const products = await attachSellersToProducts(db, catalogDocs as unknown as Record<string, unknown>[]);
    const productById = new Map(products.map((p) => [p.id, p]));

    const compactCatalog = products.map((p) => ({
      id: p.id,
      title: p.title,
      category: p.categoryName,
      price: p.effectivePrice,
      fileType: p.fileType,
      rating: p.averageRating,
      sales: p.totalSales,
      tags: p.tags,
      summary: p.shortDescription,
    }));

    const ai = new GoogleGenAI({
      apiKey: env.geminiApiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const interaction = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      store: false,
      system_instruction:
        'You are the PixelMart product specialist. Recommend ONLY products that exist in the provided JSON catalog using their exact "id". Never invent products, prices, or IDs. Select up to 4 most relevant items and explain concisely why each fits the buyer request.',
      input: `Buyer request: "${parsed.query}"\n\nAvailable PixelMart approved catalog:\n${JSON.stringify(compactCatalog)}`,
      generation_config: {
        thinking_level: 'low',
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            summary: {
              type: 'string',
              description: 'A crisp 1-2 sentence overview of how the recommended assets address the buyer request.',
            },
            matches: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  productId: { type: 'string', description: 'Exact product id from the provided catalog.' },
                  matchReason: { type: 'string', description: 'Specific 1-2 sentence reason this asset fits the request.' },
                  fitScoreLabel: {
                    type: 'string',
                    description: 'Short label such as Best Overall Fit, Strong Technical Match, or Budget Pick.',
                  },
                },
                required: ['productId', 'matchReason', 'fitScoreLabel'],
              },
            },
          },
          required: ['summary', 'matches'],
        },
      },
    });

    const rawText = interaction.output_text?.trim();
    if (!rawText) {
      res.status(502).json({ error: 'AI service returned an empty recommendation payload.' });
      return;
    }

    const aiResult = JSON.parse(rawText) as {
      summary: string;
      matches: { productId: string; matchReason: string; fitScoreLabel: string }[];
    };

    const verifiedRecommendations = (aiResult.matches || [])
      .filter((m) => productById.has(m.productId))
      .slice(0, 4)
      .map((m) => ({
        product: productById.get(m.productId)!,
        matchReason: m.matchReason,
        fitScoreLabel: m.fitScoreLabel,
      }));

    res.json({
      query: parsed.query,
      summary: aiResult.summary || 'Here are the best matching verified assets from PixelMart.',
      recommendations: verifiedRecommendations,
    });
  } catch (err) {
    handleRouteError(res, err, 'Failed to generate AI recommendations');
  }
});
