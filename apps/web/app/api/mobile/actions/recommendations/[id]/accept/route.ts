import type { NextRequest } from 'next/server';
import { acceptRecommendation, recommendationNoteBodySchema } from '@/lib/recommendations/commands';
import { runMobileRecommendationCommand } from '@/lib/mobile/recommendation-command-route';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return runMobileRecommendationCommand(request, context, {
    bodySchema: recommendationNoteBodySchema,
    capability: 'recommendation.act',
    execute: ({ body, client, organizationId, recommendationId }) =>
      acceptRecommendation(client, { ...body, organizationId, recommendationId }),
  });
}
