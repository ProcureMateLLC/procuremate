import type { NextRequest } from 'next/server';
import { idempotencyKey } from '@/lib/api/idempotency';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { loadMobileRequests } from '@/lib/mobile/requests-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import {
  createRequests,
  RequestCreateError,
  requestCreateBodySchema,
} from '@/lib/requests/create-command';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const sb = await createClient();
    return ok(await loadMobileRequests(sb, session.organizationId, session.userId));
  } catch (error) {
    return fromError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!MOBILE_SERVER_CAPABILITIES.request_actions) {
      return fail('Request actions are not enabled', 403, 'capability_disabled');
    }
    // Same billing step as the request decision commands — see
    // runMobileRequestCommand for why requests are billing-guarded stock writes.
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const input = requestCreateBodySchema.parse(await request.json());
    const clientRequestId = idempotencyKey(request);
    if (!clientRequestId) return fail('A request id is required', 400, 'request_id_required');
    const receipt = await createRequests(session, input, clientRequestId);
    return ok(receipt);
  } catch (error) {
    if (error instanceof RequestCreateError) {
      return fail(error.message, error.status, error.code);
    }
    return fromError(error);
  }
}
