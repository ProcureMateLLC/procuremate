import type { NextRequest } from 'next/server';
import { hasCurrentLegalConsent, LEGAL_CONSENT_VERSION } from '@procuremate/shared-types';
import { fail, fromError, ok } from '@/lib/api/respond';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { bearerToken, createClient } from '@/lib/supabase/server';
import { readVerifiedUser } from '@/lib/auth/verified-user';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const token = await bearerToken();
    if (!token) return fail('Unauthorized', 401, 'unauthorized');
    const supabase = await createClient();
    const user = await readVerifiedUser(supabase, token);
    if (!user) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, user.id);
    if (limited) return limited;
    return ok(
      {
        userId: user.id,
        version: LEGAL_CONSENT_VERSION,
        accepted: hasCurrentLegalConsent(user.user_metadata),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return fromError(error);
  }
}
