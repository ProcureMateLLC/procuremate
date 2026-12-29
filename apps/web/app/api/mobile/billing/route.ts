import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { fail, fromError, ok } from '@/lib/api/respond';
import { canAdminister } from '@/lib/auth/permissions';
import { getSession } from '@/lib/auth/session';
import { loadBillingContext } from '@/lib/billing/context-load';
import { buildMobileBilling } from '@/lib/mobile/billing';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!canAdminister(session.role)) return fail('Only managers can manage billing', 403);

    const details = z
      .literal('1')
      .optional()
      .parse(new URL(request.url).searchParams.get('details') ?? undefined);
    return ok(
      buildMobileBilling(
        await loadBillingContext(await createClient(), session.organizationId),
        Date.now(),
        details === '1',
      ),
    );
  } catch (error) {
    return fromError(error);
  }
}
