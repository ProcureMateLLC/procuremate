import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { loadPurchaseReview, writePurchaseReview } from '@/lib/invoices/purchase-review-load';

export const dynamic = 'force-dynamic';
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Only owners and managers can review purchases', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const result = await writePurchaseReview(
      await createClient(),
      session.organizationId,
      session.userId,
      await readBoundedJson(request, 1_000_000),
    );
    return result.ok
      ? ok(result.data, { headers: { 'cache-control': 'private, no-store' } })
      : result.response;
  } catch (error) {
    return fromError(error);
  }
}
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Only owners and managers can review purchases', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const result = await loadPurchaseReview(
      await createClient(),
      Object.fromEntries(request.nextUrl.searchParams),
    );
    return result.ok
      ? ok(result.data, { headers: { 'cache-control': 'private, no-store' } })
      : result.response;
  } catch (error) {
    return fromError(error);
  }
}
