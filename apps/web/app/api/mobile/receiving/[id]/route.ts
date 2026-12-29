import type { NextRequest } from 'next/server';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { loadMobileReceivingDetail } from '@/lib/mobile/receiving-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return fail('Receiving item not found', 404, 'not_found');

    const sb = await createClient();
    const detail = await loadMobileReceivingDetail(sb, session.organizationId, id);
    if (!detail) return fail('Receiving item not found', 404, 'not_found');
    return ok(detail);
  } catch (error) {
    return fromError(error);
  }
}
