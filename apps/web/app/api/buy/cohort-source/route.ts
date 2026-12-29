import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { cohortSourceReviewSchema } from '@/lib/buy/cohort-source';

export const dynamic = 'force-dynamic';
/** Human review endpoint, never a service-role proxy. SQL checks the separately
 * provisioned reviewer and independence for every operation. No raw peer data. */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const command = cohortSourceReviewSchema.parse(await readBoundedJson(request, 4096));
    const { data, error } = await (
      await createClient()
    ).rpc('review_procurement_cohort_source_v1', { p_command: command });
    if (error?.code === '42501')
      return fail('Independent provisioned reviewer permission required.', 403, 'capability');
    if (error?.code === 'PT409' || error?.code === '23505')
      return fail(
        'This source review has changed. Review its current authorization.',
        409,
        'conflict',
      );
    if (error?.code === '22023')
      return fail('Current business and original-file evidence required.', 422, 'invalid_review');
    if (error) throw error;
    return ok(data);
  } catch (error) {
    return fromError(error);
  }
}
