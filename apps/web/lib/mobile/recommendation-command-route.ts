import type { NextRequest } from 'next/server';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { z } from 'zod';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { hasCapability } from '@/lib/auth/capabilities';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { RecommendationCommandError, recommendationIdSchema } from '@/lib/recommendations/commands';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

type CommandClient = SupabaseClient<Database>;

export async function runMobileRecommendationCommand<TBody, TReceipt>(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
  options: Readonly<{
    bodySchema: z.ZodType<TBody>;
    capability: 'recommendation.act' | 'recommendation.lifecycle';
    execute: (input: {
      body: TBody;
      client: CommandClient;
      organizationId: string;
      recommendationId: string;
    }) => Promise<TReceipt>;
  }>,
): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    if (session.role === 'staff') {
      return fail('Only owners and managers can manage purchase recommendations', 403, 'forbidden');
    }

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    // The handheld reaches recommendations through here rather than the web
    // routes, so the Restock preview gate has to be repeated on this seam — a
    // session withheld from the board must not be able to accept a purchase (and
    // record its spend) from a phone. One check covers accept, dismiss and
    // mark-purchased, the same way one gate covers /buy, /restock and /orders.
    const gated = await requireRestockAccess();
    if (gated) return gated;

    const recommendationId = recommendationIdSchema.parse((await context.params).id);
    const client = await createClient();
    if (!(await hasCapability(client, session.userId, options.capability))) {
      return fail('You cannot manage purchase recommendations', 403, 'forbidden');
    }
    const body = options.bodySchema.parse(await request.json());
    return ok(
      await options.execute({
        body,
        client,
        organizationId: session.organizationId,
        recommendationId,
      }),
    );
  } catch (error) {
    return error instanceof RecommendationCommandError ? fromRpcError(error) : fromError(error);
  }
}
