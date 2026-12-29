import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { ok, fail, fromError } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { loadNotifications } from '@/lib/notifications/feed-load';

export const dynamic = 'force-dynamic';

/**
 * The bell's data (PM-350): this user's own notifications, newest first. The authenticated
 * client provides RLS and the loader repeats the session's org/user filters in the query.
 */
export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const supabase = await createClient();
    const items = await loadNotifications(supabase, session.organizationId, session.userId);
    return ok({ items });
  } catch (err) {
    return fromError(err);
  }
}
