import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { fail, failInternal, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requirePhoneSetupAccess } from '@/lib/camera/phone-setup-access';
import {
  PHONE_SETUP_MIN_AGENT_VERSION,
  phoneSetupReceiptSchema,
  phoneSetupStartSchema,
} from '@/lib/camera/phone-setup';
import { createPhoneSetupAssertion } from '@/lib/camera/bridge-session';
import { isAgentVersionSupported } from '@/lib/camera/availability';
import { isCameraOwnerOnline } from '@/lib/cameras/owner-availability';
import { isReservedRoomName } from '@/lib/locations/reserved';
import { getEnv } from '@/lib/env';

export const dynamic = 'force-dynamic';
const privateHeaders = { 'Cache-Control': 'private, no-store' };

export async function GET(request: NextRequest) {
  try {
    const access = await requirePhoneSetupAccess(request);
    if (access instanceof Response) return access;
    const [agents, rooms] = await Promise.all([
      access.supabase
        .from('agents')
        .select('id,name,status,agent_version,last_heartbeat_at')
        .eq('organization_id', access.session.organizationId)
        .in('status', ['online', 'offline'])
        .limit(251),
      access.supabase
        .from('rooms')
        .select('id,name')
        .eq('organization_id', access.session.organizationId)
        .order('name')
        .limit(251),
    ]);
    if (agents.error || rooms.error) return failInternal(agents.error ?? rooms.error);
    if (agents.data.length > 250 || rooms.data.length > 250)
      return fail(
        'There are too many rooms or computers to load setup safely.',
        422,
        'page_limit_exceeded',
      );
    return ok(
      {
        runtimes: agents.data.map((agent) => ({
          id: agent.id,
          name: agent.name ?? 'Facility computer',
          state: !isCameraOwnerOnline(agent)
            ? 'offline'
            : isAgentVersionSupported(agent.agent_version, PHONE_SETUP_MIN_AGENT_VERSION)
              ? 'ready'
              : 'update_required',
        })),
        rooms: rooms.data.filter((room) => !isReservedRoomName(room.name)),
      },
      { headers: privateHeaders },
    );
  } catch (error) {
    return fromError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const access = await requirePhoneSetupAccess(request);
    if (access instanceof Response) return access;
    const body = phoneSetupStartSchema.parse(await readBoundedJson(request, 4096));
    const { data, error } = await access.supabase.rpc('phone_camera_setup_start', {
      p_request_id: body.request_id,
      p_agent_id: body.agent_id,
      p_nonce_hash: createHash('sha256').update(body.nonce).digest('hex'),
    });
    if (error) return fromRpcError(error);
    const session = phoneSetupReceiptSchema.parse(data);
    const assertion = createPhoneSetupAssertion(
      {
        agent_id: session.agent_id,
        organization_id: access.session.organizationId,
        user_id: access.session.userId,
        session_id: session.id,
        nonce: body.nonce,
        expires_at: session.expires_at,
      },
      getEnv().SUPABASE_SERVICE_ROLE_KEY,
    );
    return ok({ session, assertion }, { headers: privateHeaders });
  } catch (error) {
    return fromError(error);
  }
}
