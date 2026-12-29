import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { repeatPreferenceSchema } from '@/lib/buy/buy-again';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Only owners and managers can change purchasing preferences', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const input = repeatPreferenceSchema.parse(await readBoundedJson(request, 4096));
    const { data, error } = await (
      await createClient()
    ).rpc('set_repeat_preference_v1', {
      p_product: input.productId,
      p_preference: input.preference,
    });
    if (error)
      return fail(
        'Preference could not be saved',
        error.code === '42501' ? 403 : 503,
        'preference_unavailable',
      );
    return ok(repeatPreferenceSchema.parse(data));
  } catch (error) {
    return fromError(error);
  }
}
