import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { canExchangeSetupAssertion } from '@/lib/agent/bridge-actor';
import { loadBridgeActorRole } from '@/lib/agent/bridge-actor-load';
import { fail, failInternal, fromError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { verifyCameraViewAssertion } from '@/lib/camera/bridge-session';
import { canViewSiblingCamera } from '@/lib/cameras/view-only';
import { deviceInfoText } from '@/lib/cameras/device-info';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';
const bodySchema = z.object({ assertion: z.string().min(32).max(4096) }).strict();
const VIEW_SESSION_DURATION_MS = 5 * 60_000;

export async function POST(request: NextRequest) {
  let agent: Awaited<ReturnType<typeof authenticateAgent>>;
  try {
    agent = await authenticateAgent(request);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.error('agent authentication lookup failed', { route: 'camera-view-authorize', error });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
  if (!agent) return fail('Unauthorized', 401);
  const limited = await checkRateLimit(rateLimiters.standard, agent.agentId);
  if (limited) return limited;

  try {
    const body = bodySchema.parse(await readBoundedJson(request, 8 * 1024));
    const grant = verifyCameraViewAssertion(body.assertion, getEnv().SUPABASE_SERVICE_ROLE_KEY);
    if (
      grant?.agent_id !== agent.agentId ||
      grant.organization_id !== agent.organizationId ||
      grant.owner_agent_id === agent.agentId
    ) {
      return fail(
        'View authorization expired or was rejected. Refresh camera setup.',
        409,
        'camera_view_rejected',
      );
    }
    const sb = createServiceRoleClient();
    const actor = await loadBridgeActorRole(sb, grant.user_id, agent.organizationId);
    if (!actor.ok) return failInternal(actor.error);
    if (!canExchangeSetupAssertion(actor.role)) {
      return fail(
        'View authorization expired or was rejected. Refresh camera setup.',
        409,
        'camera_view_rejected',
      );
    }
    // This authenticated agent seam only reads metadata. An offline owner stays
    // the counting owner; neither expiry nor a successful preview claims it.
    const { data: camera, error } = await sb
      .from('cameras')
      .select('id, organization_id, agent_ref, status, device_info, ip_address, mac_address')
      .eq('organization_id', agent.organizationId)
      .eq('id', grant.camera_id)
      .eq('connection_type', 'rtsp')
      .maybeSingle();
    if (error) return failInternal(error);
    if (
      camera?.organization_id !== agent.organizationId ||
      camera.agent_ref !== grant.owner_agent_id ||
      !canViewSiblingCamera(camera, agent.agentId)
    ) {
      return fail(
        'This camera changed. Refresh camera setup before viewing it.',
        409,
        'camera_view_rejected',
      );
    }
    // The setup assertion limits redemption; viewing gets a full bounded window
    // only after the current owner check completes, while the assertion is valid.
    const authorizedAt = Date.now();
    if (grant.exp * 1000 <= authorizedAt) {
      return fail(
        'View authorization expired or was rejected. Refresh camera setup.',
        409,
        'camera_view_rejected',
      );
    }
    return ok({
      camera_id: camera.id,
      owner_agent_id: camera.agent_ref,
      ip: camera.ip_address,
      mac: camera.mac_address,
      onvif_epr: deviceInfoText(camera.device_info, 'onvif_epr'),
      expires_at: new Date(authorizedAt + VIEW_SESSION_DURATION_MS).toISOString(),
    });
  } catch (error) {
    return fromError(error);
  }
}
