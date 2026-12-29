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
import { squareAvailable, squareConfig, squareCaptureAvailable } from '@/lib/pos/square/config';
import { SquareConnectionError } from '@/lib/pos/square/connection-contracts';
import { squareAuthorizationStore, loadSquareConnections } from '@/lib/pos/square/source-store';
import { beginSquareAuthorization } from '@/lib/pos/square/oauth';

export const dynamic = 'force-dynamic';
export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to manage Square.', 401, 'unauthorized');
    if (session.role === 'staff') return fail('POS permission required.', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const available = squareAvailable();
    return ok(
      {
        available,
        captureAvailable: squareCaptureAvailable(),
        environment: available ? squareConfig().environment : null,
        connections: await loadSquareConnections(await createClient()),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return fail('Square settings could not be loaded. Try again.', 503, 'unavailable');
  }
}
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to connect Square.', 401, 'unauthorized');
    if (session.role === 'staff') return fail('POS permission required.', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const config = squareConfig();
    const started = await beginSquareAuthorization(
      config,
      await readBoundedJson(request, 2048),
      squareAuthorizationStore(await createClient(), createServiceRoleClient()),
    );
    const response = ok(
      { authorizationUrl: started.authorizationUrl },
      { headers: { 'Cache-Control': 'no-store' } },
    );
    response.cookies.set(started.cookie);
    return response;
  } catch (error) {
    if (error instanceof SquareConnectionError)
      return fail(
        'Square connection could not be started. Review your choices or try again.',
        error.code === 'forbidden' ? 403 : error.code === 'conflict' ? 409 : 503,
        error.code,
      );
    return fromError(error);
  }
}
