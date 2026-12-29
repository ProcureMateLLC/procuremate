import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { ok, fail, fromError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { markNotificationsRead } from '@/lib/notifications/mark-read';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

// Opening the bell marks the unread ones read — the bell sends their ids. Capped so a
// runaway client can't send an unbounded list.
const schema = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).strict();

/**
 * Mark notifications read for THIS user (PM-350). RLS is authoritative and the command
 * repeats org/user filters, so foreign ids match nothing. Replays are a no-op.
 */
export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { ids } = schema.parse(await req.json());
    const supabase = await createClient();
    return ok(
      await markNotificationsRead(supabase, {
        organizationId: session.organizationId,
        userId: session.userId,
        ids,
        readAt: new Date().toISOString(),
      }),
    );
  } catch (err) {
    return fromError(err);
  }
}
