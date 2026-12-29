import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { fail, fromError } from '@/lib/api/respond';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { loadPurchaseReviewSource } from '@/lib/invoices/purchase-review-load';
export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Only owners and managers can review purchase sources', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    return await loadPurchaseReviewSource(
      await createClient(),
      session.organizationId,
      request.nextUrl.searchParams.get('id') ?? '',
    );
  } catch (error) {
    return fromError(error);
  }
}
