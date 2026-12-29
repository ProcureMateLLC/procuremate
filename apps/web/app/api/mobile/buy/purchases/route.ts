import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { fail, fromError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { confirmPurchaseInvoice } from '@/lib/purchasing/purchase-confirmation';
import { loadPurchaseReconciliation } from '@/lib/purchasing/purchase-confirmation-load';

export const dynamic = 'force-dynamic';

/** New route: installed receiving payloads and their stock semantics are unchanged. */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    if (session.role === 'staff')
      return fail('Only owners and managers can confirm purchases', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const result = await confirmPurchaseInvoice(
      await createClient(),
      session.organizationId,
      await readBoundedJson(request, 1_000_000),
    );
    return result.ok ? ok(result.data) : result.response;
  } catch (error) {
    return fromError(error);
  }
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    if (session.role === 'staff')
      return fail('Only owners and managers can view purchase reconciliation', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const result = await loadPurchaseReconciliation(
      await createClient(),
      request.nextUrl.searchParams.get('claimId') ?? '',
    );
    return result ? ok(result) : fail('Purchase unavailable', 404, 'not_found');
  } catch (error) {
    return fromError(error);
  }
}
