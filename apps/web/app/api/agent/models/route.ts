import { type NextRequest } from 'next/server';
import { fail, failInternal, ok } from '@/lib/api/respond';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { getEnv } from '@/lib/env';
import { isClipEgressAuthorized } from '@/lib/camera/clip-egress';
import { logger } from '@/lib/logger';
import { cloudRecognitionReady } from '@/lib/vision/clip-recognition';

export const dynamic = 'force-dynamic';

/**
 * Camera helpers use their bundled palm detector and Gemini clip recognition.
 * Schema v5 can represent zero downloadable roles. Older clients require
 * local artifacts, so ask them to update instead of serving retired models.
 */
export async function GET(req: NextRequest) {
  let agent: Awaited<ReturnType<typeof authenticateAgent>>;
  try {
    agent = await authenticateAgent(req);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.error('agent authentication lookup failed', { route: 'models', error });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
  if (!agent) return fail('Unauthorized', 401, 'unauthorized');
  const limited = await checkRateLimit(rateLimiters.standard, agent.agentId);
  if (limited) return limited;

  if (req.headers.get('X-ProcureMate-Model-Manifest') !== '5') {
    return fail(
      'Update ProcureMate Desktop to the latest version, then restart camera monitoring.',
      426,
      'helper_update_required',
    );
  }

  try {
    const env = getEnv();
    if (!cloudRecognitionReady(env)) {
      return fail('Cloud camera recognition is not configured.', 503, 'recognition_not_configured');
    }
    if (!isClipEgressAuthorized(agent.organizationId, env)) {
      return fail(
        'Camera clip reading is not switched on for this workspace yet.',
        503,
        'recognition_not_configured',
      );
    }
    return ok({
      schema_version: 5,
      required_roles: [],
      recognition: { mode: 'cloud' },
      artifacts: [],
      unavailable_roles: [],
    });
  } catch (error) {
    return failInternal(error);
  }
}
