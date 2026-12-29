import type { NextRequest } from 'next/server';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { loadMobileReviewExtras } from '@/lib/mobile/review-extras-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * What one camera card offers beyond confirm / name the item / nothing changed:
 * the one-step add of a product the room does not list, and the unit switch
 * (`lib/mobile/review-extras.ts`, built by the web card's own rules). A route
 * of its own because installed builds parse `MobileReviewItem` `.strict()`.
 *
 * A read, so ungated by billing and by `review_decision`, like the queue read;
 * the writes it leads to carry both gates. Only a queued camera reading has
 * extras: any other source, a malformed id, a record no longer waiting, or a
 * photo-backed record from before the text contract (which has nothing to
 * offer, and whose photo this read never signs) is a 404, which an older phone
 * and a newer one both read as "nothing more".
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ source: string; id: string }> },
) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { source, id } = await params;
    if (source !== 'inference_result' || !isUuid(id)) {
      return fail('Review record not found', 404, 'not_found');
    }

    const sb = await createClient();
    const extras = await loadMobileReviewExtras(sb, session.organizationId, id);
    if (!extras) return fail('Review record not found', 404, 'not_found');
    return ok(extras);
  } catch (error) {
    return fromError(error);
  }
}
