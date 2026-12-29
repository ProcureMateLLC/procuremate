import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, failInternal, fromError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { createBridgeAssertion } from '@/lib/camera/bridge-session';
import { getEnv } from '@/lib/env';

export const dynamic = 'force-dynamic';
const MAX_BODY_BYTES = 4 * 1024;
const bodySchema = z.object({ agent_id: z.string().uuid() });

export async function POST(request: Request) {
  try {
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role))
      return fail('Only an admin can connect cameras.', 403, 'forbidden');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = bodySchema.parse(await readBoundedJson(request, MAX_BODY_BYTES));
    const supabase = await createClient();
    const { data: agent, error } = await supabase
      .from('agents')
      .select('id')
      .eq('id', body.agent_id)
      .eq('organization_id', session.organizationId)
      .maybeSingle();
    if (error) return failInternal(error);
    if (!agent) {
      return fail('This camera runtime is linked to another workspace.', 409, 'wrong_workspace');
    }

    const signed = createBridgeAssertion(
      {
        agent_id: agent.id,
        organization_id: session.organizationId,
        user_id: session.userId,
      },
      getEnv().SUPABASE_SERVICE_ROLE_KEY,
    );
    return ok({ assertion: signed.assertion, expires_at: signed.expiresAt });
  } catch (error) {
    return fromError(error);
  }
}
