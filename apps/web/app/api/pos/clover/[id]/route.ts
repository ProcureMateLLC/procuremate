import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { sourceActionSchema } from '@/lib/sources/processing';
import { CloverConnectionError } from '@/lib/pos/clover/connection-contracts';
import { controlCloverSource, runCloverSource } from '@/lib/pos/clover/sync-store';
import { cloverCaptureAvailable, cloverConfig } from '@/lib/pos/clover/config';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to manage Clover.', 401, 'unauthorized');
    if (session.role === 'staff') return fail('POS permission required.', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { action } = sourceActionSchema.parse(await readBoundedJson(request, 1024));
    // Stopping/revoking consent remains possible with an expired plan or rollout flag off.
    if (action === 'resume' || action === 'retry') {
      const locked = await requireUnlockedWorkspace();
      if (locked) return locked;
      const gated = await requireRestockAccess();
      if (gated) return gated;
    }
    const id = (await context.params).id;
    await controlCloverSource(await createClient(), id, action);
    const result =
      action === 'retry' && cloverCaptureAvailable()
        ? await runCloverSource(createServiceRoleClient(), id, cloverConfig())
        : null;
    return ok({ saved: true, result }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof CloverConnectionError)
      return fail(
        'Clover change could not be saved. Reload and try again.',
        error.code === 'forbidden' ? 403 : error.code === 'conflict' ? 409 : 503,
        error.code,
      );
    return fromError(error);
  }
}
