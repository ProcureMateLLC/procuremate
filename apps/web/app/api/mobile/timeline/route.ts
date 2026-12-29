import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { loadMobileTimeline } from '@/lib/mobile/timeline-load';
import { parseMobileTimelineQuery } from '@/lib/mobile/timeline';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const query = parseMobileTimelineQuery(new URL(request.url).searchParams);
    const sb = await createClient();
    return ok(await loadMobileTimeline(sb, session.organizationId, query));
  } catch (error) {
    return fromError(error);
  }
}
