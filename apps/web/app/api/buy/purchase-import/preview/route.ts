import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { hasCapability } from '@/lib/auth/capabilities';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { previewPurchaseFile } from '@/lib/purchasing/file-import';

export const dynamic = 'force-dynamic';

/** Bounded dry run only. Posting requires PM-663 retained-file authorization. */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Purchase review permission required', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    if (!(await hasCapability(await createClient(), session.userId, 'invoice.confirm')))
      return fail('Purchase review permission required', 403, 'capability');
    const body = await readBoundedJson(request, 1_048_576);
    try {
      return ok(previewPurchaseFile(body));
    } catch (error) {
      return fail(error instanceof Error ? error.message : 'Invalid file mapping', 422, 'invalid');
    }
  } catch (error) {
    return fromError(error);
  }
}
