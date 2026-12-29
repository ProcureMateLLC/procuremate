import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { loadSourceHealth, SourceProcessingError } from '@/lib/sources/processing';

export const dynamic = 'force-dynamic';
export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff') return fail('Source permission required', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    return ok(await loadSourceHealth(await createClient()));
  } catch (error) {
    if (error instanceof SourceProcessingError)
      return fail('Source health unavailable', error.code === 'forbidden' ? 403 : 503, error.code);
    return fromError(error);
  }
}
