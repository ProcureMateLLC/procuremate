import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { loadPriceAnalysis } from '@/lib/pricing/price-analysis-load';
import { catalogueEnabled } from '@/lib/ordering/config';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;
const querySchema = z.strictObject({
  requiredUnits: z
    .string()
    .regex(/^[1-9]\d{0,6}$/)
    .optional(),
});
async function handle(req: NextRequest, params: Promise<{ id: string }>, refresh: boolean) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (refresh) {
      const csrf = assertSameOrigin(req);
      if (csrf) return csrf;
      if (session.role === 'staff')
        return fail('Price research permission required', 403, 'capability');
      const locked = await requireUnlockedWorkspace();
      if (locked) return locked;
      if (!catalogueEnabled())
        return fail('Current price checks are not configured.', 503, 'not_configured');
    }
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404);
    const query = querySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
    const result = await loadPriceAnalysis(await createClient(), session.organizationId, {
      itemId: id,
      now: new Date(),
      viewer: { userId: session.userId, role: session.role },
      ...query,
      refresh,
    });
    return result
      ? ok(result)
      : fail('Exact product unavailable. Confirm the product in Inventory.', 404, 'not_found');
  } catch (error) {
    return fromError(error);
  }
}
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const response = await handle(req, params, false);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const response = await handle(req, params, true);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}
