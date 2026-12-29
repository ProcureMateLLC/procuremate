import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import {
  createRequests,
  RequestCreateError,
  requestCreateBodySchema,
} from '@/lib/requests/create-command';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    // Requests move stock; a billing-locked workspace is refused on every
    // surface that can create or advance one (mirrored on /api/mobile/requests).
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const input = requestCreateBodySchema.parse(await request.json());
    return ok(await createRequests(session, input));
  } catch (error) {
    if (error instanceof RequestCreateError) {
      return fail(error.message, error.status, error.code);
    }
    return fromError(error);
  }
}
