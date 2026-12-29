import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { cohortConsentCommandSchema } from '@/lib/buy/cohort';
import { loadCohortConsent, mutateCohortConsent } from '@/lib/buy/cohort-load';
export const dynamic = 'force-dynamic';
export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role !== 'owner')
      return fail('Only the organization owner can manage this consent', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    return ok({ consent: await loadCohortConsent(await createClient(), session.organizationId) });
  } catch (error) {
    return fromError(error);
  }
}
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role !== 'owner')
      return fail('Only the organization owner can manage this consent', 403, 'capability');
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const command = cohortConsentCommandSchema.parse(await readBoundedJson(req, 1024));
    // Removing permission stays available after billing or Restock access changes.
    if (command.action === 'opt_in') {
      const locked = await requireUnlockedWorkspace();
      if (locked) return locked;
      const gated = await requireRestockAccess();
      if (gated) return gated;
    }
    const result = await mutateCohortConsent(await createClient(), session.organizationId, command);
    if (result.error) {
      if (result.error.code === 'PT409' || result.error.code === '40001')
        return fail('Consent changed. Reload before opting in.', 409, 'consent_changed');
      if (result.error.code === '42501')
        return fail('Owner permission is no longer available.', 403, 'capability');
      if (result.error.code === '22023')
        return fail('Review the current consent before opting in.', 422, 'invalid_consent');
      throw result.error;
    }
    return ok({ consent: result.consent });
  } catch (error) {
    if (error instanceof SyntaxError) return fail('Invalid JSON', 422, 'invalid_consent');
    return fromError(error);
  }
}
