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
import { createServiceRoleClient } from '@/lib/supabase/service';
import { retainPurchaseFile } from '@/lib/sources/purchase-files';
import { SourceProcessingError } from '@/lib/sources/processing';

export const dynamic = 'force-dynamic';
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
    const sb = await createClient();
    if (!(await hasCapability(sb, session.userId, 'invoice.confirm')))
      return fail('Purchase review permission required', 403, 'capability');
    return ok(
      await retainPurchaseFile(
        sb,
        createServiceRoleClient(),
        session,
        await readBoundedJson(request, 1_048_576),
      ),
    );
  } catch (error) {
    if (error instanceof SourceProcessingError)
      return fail(
        'File could not be prepared. Keep the original and retry, or review source health.',
        error.code === 'forbidden' ? 403 : error.code === 'conflict' ? 409 : 503,
        error.code,
      );
    return fromError(error);
  }
}
