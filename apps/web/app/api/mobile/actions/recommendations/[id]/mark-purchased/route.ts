import type { NextRequest } from 'next/server';
import {
  markRecommendationPurchased,
  recommendationPurchaseBodySchema,
} from '@/lib/recommendations/commands';
import { runMobileRecommendationCommand } from '@/lib/mobile/recommendation-command-route';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return runMobileRecommendationCommand(request, context, {
    bodySchema: recommendationPurchaseBodySchema,
    capability: 'recommendation.lifecycle',
    execute: ({ body, client, organizationId, recommendationId }) =>
      markRecommendationPurchased(client, { ...body, organizationId, recommendationId }),
  });
}
