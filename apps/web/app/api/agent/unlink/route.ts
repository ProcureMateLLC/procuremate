import type { NextRequest } from 'next/server';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { fail, failInternal, ok } from '@/lib/api/respond';
import { logger } from '@/lib/logger';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  let agent: Awaited<ReturnType<typeof authenticateAgent>>;
  try {
    agent = await authenticateAgent(request);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.error('agent authentication lookup failed', { route: 'unlink', error });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
  if (!agent) return fail('Unauthorized', 401);
  const limited = await checkRateLimit(rateLimiters.standard, agent.agentId);
  if (limited) return limited;

  try {
    const { error } = await createServiceRoleClient()
      .from('agents')
      .update({
        status: 'revoked',
        token_hash: null,
        pairing_code: null,
        pairing_expires_at: null,
      })
      .eq('id', agent.agentId)
      .eq('organization_id', agent.organizationId)
      .neq('status', 'revoked');
    if (error) return failInternal(error);
    logger.info('camera agent retired its own workspace link', {
      agentId: agent.agentId,
      organizationId: agent.organizationId,
    });
    return ok({ retired: true });
  } catch (error) {
    return failInternal(error);
  }
}
