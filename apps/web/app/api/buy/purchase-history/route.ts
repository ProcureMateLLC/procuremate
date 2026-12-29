import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import {
  loadPurchaseHistory,
  processPurchaseHistory,
} from '@/lib/purchasing/purchase-history-load';

export const dynamic = 'force-dynamic';

/** Default is a read-only dry run. A recorded run is a frozen historical receipt,
 * never a request to promote unverified legacy rows or dispatch provider work. */
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Only owners and managers can review purchasing history', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const result = await loadPurchaseHistory(
      await createClient(),
      Object.fromEntries(request.nextUrl.searchParams),
    );
    return result.ok ? ok(result.data) : result.response;
  } catch (error) {
    return fromError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Only owners and managers can process purchasing history', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const result = await processPurchaseHistory(
      await createClient(),
      await readBoundedJson(request, 4096),
    );
    return result.ok ? ok(result.data) : result.response;
  } catch (error) {
    return fromError(error);
  }
}
