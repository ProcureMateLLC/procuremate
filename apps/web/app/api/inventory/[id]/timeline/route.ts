import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { loadItemTimeline } from '@/lib/inventory/timeline-load';

export const dynamic = 'force-dynamic'; // never cache inventory state

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return fail('Item not found', 404);

    const supabase = await createClient();
    const events = await loadItemTimeline(supabase, session.organizationId, id);
    if (events === null) return fail('Item not found', 404);
    return ok({ events });
  } catch (err) {
    return fromError(err);
  }
}
