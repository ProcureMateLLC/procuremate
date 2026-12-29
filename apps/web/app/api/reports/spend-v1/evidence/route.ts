import { z } from 'zod';
import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { hasCapability } from '@/lib/auth/capabilities';
import { createClient } from '@/lib/supabase/server';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { fail, fromError, ok } from '@/lib/api/respond';
import { loadSpendEvidence } from '@/lib/reports/spend-evidence-load';
import { SpendReadError } from '@/lib/reports/spend-metrics-load';
export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  let response: Response;
  try {
    const session = await getSession();
    if (!session) response = fail('Unauthorized', 401, 'unauthorized');
    else if (session.role === 'staff')
      response = fail(
        'Ask an owner or manager to review the private purchase source.',
        403,
        'capability',
      );
    else {
      const limited = await checkRateLimit(rateLimiters.standard, session.userId);
      if (limited) response = limited;
      else {
        const sb = await createClient();
        if ((await loadBillingPlan(sb, session.organizationId)).plan !== 'pro')
          response = fail('Spend reports are included with Pro.', 403, 'plan_required');
        else if (!(await hasCapability(sb, session.userId, 'invoice.confirm')))
          response = fail('Purchase review permission required.', 403, 'capability');
        else {
          const gated = await requireRestockAccess();
          if (gated) response = gated;
          else {
            const query = z
              .strictObject({ factId: z.uuid(), scope: z.string().max(20000) })
              .parse(Object.fromEntries(request.nextUrl.searchParams));
            let scope: unknown;
            try {
              scope = JSON.parse(query.scope) as unknown;
            } catch {
              throw new SpendReadError('Invalid report scope.', '22023');
            }
            response = ok(
              await loadSpendEvidence(sb, session.organizationId, { factId: query.factId, scope }),
            );
          }
        }
      }
    }
  } catch (error) {
    response =
      error instanceof SpendReadError
        ? fail(
            error.message,
            error.code === '42501'
              ? 403
              : error.code === '22023'
                ? 422
                : error.code === '40001' || error.code === 'snapshot_changed'
                  ? 409
                  : 503,
            error.code === '42501'
              ? 'forbidden'
              : error.code === '22023'
                ? 'invalid'
                : error.code === '40001' || error.code === 'snapshot_changed'
                  ? 'snapshot_changed'
                  : 'spend_unavailable',
          )
        : fromError(error);
  }
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  return response;
}
