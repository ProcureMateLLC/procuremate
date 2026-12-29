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
import { revokeSquareSource, loadSquareConnections } from '@/lib/pos/square/source-store';
import { SquareConnectionError } from '@/lib/pos/square/connection-contracts';
import { controlSquareSource, runSquareSource } from '@/lib/pos/square/sync-store';
import { squareCaptureAvailable, squareConfig } from '@/lib/pos/square/config';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to manage Square.', 401, 'unauthorized');
    if (session.role === 'staff') return fail('POS permission required.', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { action } = sourceActionSchema.parse(await readBoundedJson(request, 1024));
    // Stopping/revoking consent remains possible with an expired plan or rollout flag off.
    const id = (await context.params).id;
    const pendingRevoke =
      (action === 'disconnect' || action === 'retry') &&
      (await loadSquareConnections(await createClient())).some(
        (c) => c.id === id && c.status === 'revocation_pending',
      );
    if (action === 'resume' || (action === 'retry' && !pendingRevoke)) {
      const locked = await requireUnlockedWorkspace();
      if (locked) return locked;
      const gated = await requireRestockAccess();
      if (gated) return gated;
    }
    // Repeated disconnect rechecks operator/tenant and fences workers before revocation retry.
    await controlSquareSource(await createClient(), id, pendingRevoke ? 'disconnect' : action);
    const stopped =
      (action === 'disconnect' || pendingRevoke) &&
      (await loadSquareConnections(await createClient())).some(
        (c) => c.id === id && c.status === 'revocation_pending',
      );
    const result = stopped
      ? await revokeSquareSource(createServiceRoleClient(), id, squareConfig(true))
      : action === 'retry' && squareCaptureAvailable()
        ? await runSquareSource(createServiceRoleClient(), id, squareConfig())
        : null;
    return ok({ saved: true, result }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof SquareConnectionError)
      return fail(
        'Square change could not be saved. Reload and try again.',
        error.code === 'forbidden' ? 403 : error.code === 'conflict' ? 409 : 503,
        error.code,
      );
    return fromError(error);
  }
}
