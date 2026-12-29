import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { loadMobileReviewPage, ReviewQueueUnavailableError } from '@/lib/review/load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * The cursor is the page number a previous page handed back, so it is a plain
 * positive integer. Anything else is a malformed client, not an empty queue —
 * answer 422 rather than silently serving page 1.
 */
const reviewPageQuerySchema = z.object({
  cursor: z.coerce.number().int().positive().optional(),
});

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { cursor } = reviewPageQuerySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const sb = await createClient();
    return ok(await loadMobileReviewPage(sb, session.organizationId, cursor ?? 1));
  } catch (error) {
    if (error instanceof ReviewQueueUnavailableError) {
      return fail(
        'Camera changes could not load. Try again in a minute.',
        503,
        'review_unavailable',
      );
    }
    return fromError(error);
  }
}
