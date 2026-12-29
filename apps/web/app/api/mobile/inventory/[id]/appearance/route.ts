import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Tombstone for installed phones that still offer a reference-photo button.
 * Their staged photo ages out through prune-archived-images after IMAGE_RETENTION_DAYS.
 * Never delete a supplied key: it could name an archived scan original. Remove
 * this route only once installed builds no longer offer the button (WS14-T2).
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    return ok({
      appearance_enrollment: {
        status: 'not_enrolled',
        requested: 1,
        enrolled: 0,
        existing: 0,
        failed: 0,
        code: 'reference_photos_retired',
        message:
          'Reference photos are no longer needed. The camera reads each product’s label on its own.',
      },
    });
  } catch (error) {
    return fromError(error);
  }
}
