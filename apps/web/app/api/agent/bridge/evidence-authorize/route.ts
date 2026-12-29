import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { hasCapability } from '@/lib/auth/capabilities';
import { fail, failInternal, fromError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { evidenceRequestIdSchema, verifyEvidenceAssertion } from '@/lib/camera/bridge-session';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';

export const dynamic = 'force-dynamic';
const bodySchema = z
  .object({
    assertion: z.string().min(32).max(4096),
    agent_request_id: evidenceRequestIdSchema,
  })
  .strict();

function rejected() {
  // The browser grant failed, not the Helper's identity. A 401/403 here would
  // make the Helper rotate back into pairing.
  return fail(
    'Evidence authorization expired or was rejected. Open the pictures again from ProcureMate.',
    409,
    'evidence_authorization_rejected',
  );
}

/** Verify an event-only grant; never mint full bridge/setup access. */
export async function POST(request: NextRequest) {
  let agent: Awaited<ReturnType<typeof authenticateAgent>>;
  try {
    agent = await authenticateAgent(request);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.error('agent authentication lookup failed', { route: 'evidence-authorize', error });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
  if (!agent) return fail('Unauthorized', 401);
  const limited = await checkRateLimit(rateLimiters.standard, agent.agentId);
  if (limited) return limited;

  try {
    const body = bodySchema.parse(await readBoundedJson(request, 8 * 1024));
    const grant = verifyEvidenceAssertion(body.assertion, getEnv().SUPABASE_SERVICE_ROLE_KEY);
    if (
      grant?.agent_id !== agent.agentId ||
      grant.organization_id !== agent.organizationId ||
      grant.agent_request_id !== body.agent_request_id
    )
      return rejected();

    // Revocation between mint and exchange must also close picture access.
    // The authenticated agent seam reads only the signed reviewer's membership.
    const sb = createServiceRoleClient();
    const { data: reviewer, error } = await sb
      .from('users')
      .select('id')
      .eq('id', grant.user_id)
      .eq('organization_id', agent.organizationId)
      .is('removed_at', null)
      .maybeSingle();
    if (error) return failInternal(error);
    if (!reviewer || !(await hasCapability(sb, grant.user_id, 'vision.accept'))) return rejected();

    return ok({ expires_at: new Date(grant.exp * 1000).toISOString() });
  } catch (error) {
    return fromError(error);
  }
}
