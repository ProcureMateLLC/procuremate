import type { NextRequest } from 'next/server';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, failInternal, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

/** Text-only recovery journal, authenticated as this helper and tenant. */
export async function GET(req: NextRequest) {
  let agent;
  try {
    agent = await authenticateAgent(req);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    return failInternal(error, 503);
  }
  if (!agent) return fail('Unauthorized', 401, 'unauthorized');
  const limited = await checkRateLimit(rateLimiters.standard, agent.agentId);
  if (limited) return limited;
  const sb = createServiceRoleClient();
  const { data, error } = await sb.rpc('agent_camera_reassociation_receipts', {
    p_agent_id: agent.agentId,
    p_organization_id: agent.organizationId,
  });
  if (error) return failInternal(error);
  return ok({ receipts: Array.isArray(data) ? data : [] });
}
