import type { NextRequest } from 'next/server';
import { z } from 'zod';
import {
  hasCurrentLegalConsent,
  legalConsentMetadata,
  LEGAL_CONSENT_VERSION,
} from '@procuremate/shared-types';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { readVerifiedUser } from '@/lib/auth/verified-user';

const schema = z.object({ accepted: z.literal(true), version: z.string() }).strict();

export async function POST(request: NextRequest) {
  const csrf = assertSameOrigin(request);
  if (csrf) return csrf;
  try {
    const supabase = await createClient();
    const user = await readVerifiedUser(supabase);
    if (!user) return fail('Sign in to continue.', 401, 'unauthorized');
    const limited = await checkRateLimit(rateLimiters.standard, user.id);
    if (limited) return limited;
    const { version } = schema.parse(await readBoundedJson(request, 1024));
    if (version !== LEGAL_CONSENT_VERSION) {
      return fail(
        'The terms have changed. Refresh this page to review them.',
        409,
        'consent_version',
      );
    }
    if (!hasCurrentLegalConsent(user.user_metadata)) {
      const { error } = await supabase.auth.updateUser({
        data: legalConsentMetadata(version, new Date().toISOString()),
      });
      if (error)
        return fail('We could not save your acceptance. Please try again.', 503, 'consent_save');
    }
    return ok({ accepted: true });
  } catch (error) {
    return fromError(error);
  }
}
