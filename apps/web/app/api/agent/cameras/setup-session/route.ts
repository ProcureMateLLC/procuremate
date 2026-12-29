import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import type { Json } from '@procuremate/shared-types/database.types';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { fail, failInternal, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import {
  isPhoneSetupAvailable,
  phoneSetupAgentCommandSchema,
  phoneSetupReceiptSchema,
} from '@/lib/camera/phone-setup';
import { verifyPhoneSetupAssertion } from '@/lib/camera/bridge-session';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { deviceInfoText } from '@/lib/cameras/device-info';

export const dynamic = 'force-dynamic';
const querySchema = z.object({ session_id: z.string().uuid().optional() }).strict();

async function authorize(request: NextRequest) {
  try {
    const agent = await authenticateAgent(request);
    if (!agent) return fail('Unauthorized', 401, 'unauthorized');
    const limited = await checkRateLimit(rateLimiters.standard, agent.agentId);
    return limited ?? agent;
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.warn('agent authentication lookup unavailable', { route: 'phone-setup' });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
}

export async function GET(request: NextRequest) {
  const agent = await authorize(request);
  if (agent instanceof Response) return agent;
  if (!isPhoneSetupAvailable(agent.organizationId, getEnv()))
    return ok({ session: null }, { headers: { 'Cache-Control': 'no-store' } });
  try {
    const query = querySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
    const { data, error } = await createServiceRoleClient().rpc(
      'agent_phone_camera_setup_session',
      {
        p_agent_id: agent.agentId,
        p_organization_id: agent.organizationId,
        ...(query.session_id ? { p_session_id: query.session_id } : {}),
      },
    );
    if (error) return fromRpcError(error);
    const session = data === null ? null : phoneSetupReceiptSchema.parse(data);
    const cameras: { id: string; identity_key: string; ip: string }[] = [];
    if (session && ['armed', 'ready', 'authorized', 'prepared'].includes(session.state)) {
      const candidates = await createServiceRoleClient()
        .from('cameras')
        .select('id,ip_address,device_info')
        .eq('organization_id', agent.organizationId)
        .eq('agent_ref', agent.agentId)
        .eq('connection_type', 'rtsp')
        .eq('status', 'discovered')
        .is('room_id', null)
        .limit(251);
      if (candidates.error) return failInternal(candidates.error, 503);
      if (candidates.data.length > 250)
        return fail('Too many cameras to load setup safely.', 422, 'page_limit_exceeded');
      for (const camera of candidates.data) {
        const identity = deviceInfoText(camera.device_info, 'agent_identity');
        if (
          !identity ||
          !camera.ip_address ||
          ['removed_at', 'setup_dismissed_at', 'reassociated_to'].some(
            (key) => deviceInfoText(camera.device_info, key) !== null,
          )
        )
          continue;
        cameras.push({ id: camera.id, identity_key: identity, ip: camera.ip_address });
      }
    }
    return ok({ session, cameras }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return fromError(error);
  }
}

export async function POST(request: NextRequest) {
  const agent = await authorize(request);
  if (agent instanceof Response) return agent;
  if (!isPhoneSetupAvailable(agent.organizationId, getEnv()))
    return fail('Phone setup is not available.', 503, 'phone_setup_unavailable');
  try {
    const body = phoneSetupAgentCommandSchema.parse(await readBoundedJson(request, 8192));
    let payload: Json;
    if (body.action === 'authorize') {
      const assertion = verifyPhoneSetupAssertion(
        body.assertion,
        getEnv().SUPABASE_SERVICE_ROLE_KEY,
      );
      if (
        assertion?.agent_id !== agent.agentId ||
        assertion.organization_id !== agent.organizationId ||
        assertion.session_id !== body.session_id
      ) {
        // An invalid phone assertion is not a revoked Helper token. Never send
        // 401/403 here: installed runtimes treat those as an identity rejection.
        return fail(
          'Phone setup authorization was rejected. Start setup again.',
          409,
          'phone_authorization_rejected',
        );
      }
      payload = {
        nonce_hash: createHash('sha256').update(assertion.nonce).digest('hex'),
        authorization_id: body.authorization_id,
      };
    } else if (body.action === 'endpoint') {
      payload = body.endpoint;
    } else if (body.action === 'prepare') {
      payload = {
        camera_id: body.camera_id,
        room_id: body.room_id,
        monitoring_box: body.monitoring_box,
        frame_age_ms: body.frame_age_ms,
      };
    } else {
      payload = {};
    }
    const { data, error } = await createServiceRoleClient().rpc('agent_phone_camera_setup_update', {
      p_agent_id: agent.agentId,
      p_organization_id: agent.organizationId,
      p_session_id: body.session_id,
      p_action: body.action,
      p_payload: payload,
    });
    if (error) {
      const response = fromRpcError(error);
      // This denial revokes setup permission, not the already authenticated
      // runtime identity. A membership/plan change must not unlink the Helper.
      return response.status === 401 || response.status === 403
        ? fail(
            'Phone setup is no longer authorized. Start setup again.',
            409,
            'phone_authorization_rejected',
          )
        : response;
    }
    return ok(phoneSetupReceiptSchema.parse(data), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return fromError(error);
  }
}
