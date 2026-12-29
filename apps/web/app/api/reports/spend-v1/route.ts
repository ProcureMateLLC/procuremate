import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { fail, fromError, ok } from '@/lib/api/respond';
import { spendRequestSchema, spendFactsCsvStream } from '@/lib/reports/spend-metrics';
import {
  loadSpendMetricsV1,
  loadAllSpendFactsV1,
  SpendReadError,
} from '@/lib/reports/spend-metrics-load';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  let response: Response;
  try {
    const session = await getSession();
    if (!session) response = fail('Unauthorized', 401, 'unauthorized');
    else {
      const limited = await checkRateLimit(rateLimiters.standard, session.userId);
      if (limited) response = limited;
      else {
        const sb = await createClient();
        if ((await loadBillingPlan(sb, session.organizationId)).plan !== 'pro')
          response = fail('Spend reports are included with Pro.', 403, 'plan_required');
        else {
          const query = z
            .strictObject({
              request: z.string().max(20000),
              format: z.enum(['json', 'csv']).default('json'),
            })
            .parse(Object.fromEntries(request.nextUrl.searchParams));
          let rawScope: unknown;
          try {
            rawScope = JSON.parse(query.request) as unknown;
          } catch {
            throw new SpendReadError('The spend filters are invalid.', '22023');
          }
          const scope = spendRequestSchema.parse(rawScope);
          if (query.format === 'csv') {
            const { metrics, facts } = await loadAllSpendFactsV1(sb, session.organizationId, scope);
            response = new Response(spendFactsCsvStream(metrics, facts), {
              headers: {
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': 'attachment; filename="verified-spend.csv"',
                'X-Spend-Fact-Count': String(facts.length),
                'X-Spend-Fingerprint': metrics.fingerprint,
              },
            });
          } else response = ok(await loadSpendMetricsV1(sb, session.organizationId, scope));
        }
      }
    }
  } catch (error) {
    response =
      error instanceof SpendReadError
        ? fail(
            error.message,
            error.code === '40001' || error.code === 'snapshot_changed'
              ? 409
              : error.code === '42501'
                ? 403
                : error.code === '22023'
                  ? 422
                  : 503,
            error.code === '40001' || error.code === 'snapshot_changed'
              ? 'snapshot_changed'
              : error.code === '42501'
                ? 'forbidden'
                : error.code === '22023'
                  ? 'invalid'
                  : 'spend_unavailable',
          )
        : fromError(error);
  }
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  return response;
}
