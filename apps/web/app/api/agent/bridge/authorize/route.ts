import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { canExchangeSetupAssertion } from '@/lib/agent/bridge-actor';
import { loadBridgeActorRole } from '@/lib/agent/bridge-actor-load';
import { fail, failInternal, fromError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { verifyBridgeAssertion } from '@/lib/camera/bridge-session';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';
const MAX_BODY_BYTES = 8 * 1024;
const bodySchema = z.object({ assertion: z.string().min(32).max(4096) });

export async function POST(request: NextRequest) {
  let agent: Awaited<ReturnType<typeof authenticateAgent>>;
  try {
    agent = await authenticateAgent(request);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.error('agent authentication lookup failed', { route: 'bridge-authorize', error });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
  if (!agent) return fail('Unauthorized', 401);
  const limited = await checkRateLimit(rateLimiters.standard, agent.agentId);
  if (limited) return limited;

  try {
    const body = bodySchema.parse(await readBoundedJson(request, MAX_BODY_BYTES));
    const payload = verifyBridgeAssertion(body.assertion, getEnv().SUPABASE_SERVICE_ROLE_KEY);
    if (payload?.agent_id !== agent.agentId || payload?.organization_id !== agent.organizationId) {
      // This rejects the browser assertion, not the agent bearer token. Keep it
      // out of 401/403 so the helper does not mistake a bad/replayed assertion
      // for revoked agent identity and rotate back into pairing.
      return fail('Bridge authorization was rejected.', 409, 'bridge_authorization_rejected');
    }
    const actor = await loadBridgeActorRole(
      createServiceRoleClient(),
      payload.user_id,
      agent.organizationId,
    );
    if (!actor.ok) return failInternal(actor.error);
    // Membership may change after minting, and the assertion can expire during this read.
    if (!canExchangeSetupAssertion(actor.role) || payload.exp * 1000 <= Date.now()) {
      return fail('Bridge authorization was rejected.', 409, 'bridge_authorization_rejected');
    }
    return ok({ expires_at: new Date(payload.exp * 1000).toISOString() });
  } catch (error) {
    return fromError(error);
  }
}
