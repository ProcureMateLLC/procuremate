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
import { cloverAvailable, cloverConfig, cloverCaptureAvailable } from '@/lib/pos/clover/config';
import { CloverConnectionError } from '@/lib/pos/clover/connection-contracts';
import { cloverAuthorizationStore, loadCloverConnections } from '@/lib/pos/clover/source-store';
import { beginCloverAuthorization } from '@/lib/pos/clover/oauth';

export const dynamic = 'force-dynamic';
export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to manage Clover.', 401, 'unauthorized');
    if (session.role === 'staff') return fail('POS permission required.', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const available = cloverAvailable();
    return ok(
      {
        available,
        captureAvailable: cloverCaptureAvailable(),
        environment: available ? cloverConfig().environment : null,
        connections: await loadCloverConnections(await createClient()),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return fail('Clover settings could not be loaded. Try again.', 503, 'unavailable');
  }
}
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to connect Clover.', 401, 'unauthorized');
    if (session.role === 'staff') return fail('POS permission required.', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const config = cloverConfig();
    const started = await beginCloverAuthorization(
      config,
      await readBoundedJson(request, 2048),
      cloverAuthorizationStore(await createClient(), createServiceRoleClient()),
    );
    const response = ok(
      { authorizationUrl: started.authorizationUrl },
      { headers: { 'Cache-Control': 'no-store' } },
    );
    response.cookies.set(started.cookie);
    return response;
  } catch (error) {
    if (error instanceof CloverConnectionError)
      return fail(
        'Clover connection could not be started. Review your choices or try again.',
        error.code === 'forbidden' ? 403 : error.code === 'conflict' ? 409 : 503,
        error.code,
      );
    return fromError(error);
  }
}
