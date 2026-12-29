import 'server-only';

import type { AuthedAgent } from '@/lib/agent/auth';
import { hasCurrentClipConsent } from '@/lib/cameras/clip-consent';
import { isReservedRoomName } from '@/lib/locations/reserved';
import { createServiceRoleClient } from '@/lib/supabase/service';

interface OwnedActiveAgentCamera {
  cameraId: string;
  organizationId: string;
  agentId: string;
  roomId: string;
}

export interface OwnedAgentCamera {
  cameraId: string;
  organizationId: string;
  agentId: string;
}

export type AgentCameraContract =
  | { ok: true; camera: OwnedActiveAgentCamera }
  | {
      ok: false;
      status: 404 | 409;
      code: 'camera_not_found' | 'camera_inactive' | 'camera_room_invalid';
      message: string;
    };

export class AgentCameraLookupError extends Error {
  constructor() {
    super('Agent camera lookup failed');
    this.name = 'AgentCameraLookupError';
  }
}

export async function loadOwnedAgentCamera(
  agent: AuthedAgent,
  cameraId: string,
): Promise<
  | { ok: true; camera: OwnedAgentCamera }
  | { ok: false; status: 404; code: 'camera_not_found'; message: string }
> {
  const sb = createServiceRoleClient();
  const { data: camera, error } = await sb
    .from('cameras')
    .select('id, organization_id, agent_ref, connection_type')
    .eq('id', cameraId)
    .maybeSingle();
  if (error) throw new AgentCameraLookupError();
  if (
    camera?.organization_id !== agent.organizationId ||
    camera.agent_ref !== agent.agentId ||
    camera.connection_type !== 'rtsp'
  ) {
    return {
      ok: false,
      status: 404,
      code: 'camera_not_found',
      message: 'Camera not found',
    };
  }
  return {
    ok: true,
    camera: {
      cameraId: camera.id,
      organizationId: camera.organization_id,
      agentId: agent.agentId,
    },
  };
}

/**
 * Resolve the camera contract used by paid inference. The authenticated agent
 * must own the camera exactly; organization membership alone is insufficient.
 * The room relationship is read server-side and must resolve to one ordinary
 * (non-system) room.
 */
export async function loadOwnedActiveAgentCamera(
  agent: AuthedAgent,
  cameraId: string,
): Promise<AgentCameraContract> {
  const sb = createServiceRoleClient();
  const { data: camera, error: cameraError } = await sb
    .from('cameras')
    .select(
      'id, room_id, organization_id, agent_ref, status, connection_type, frame_egress_acknowledged_at, frame_egress_acknowledged_by, frame_egress_consent_version',
    )
    .eq('id', cameraId)
    .maybeSingle();

  if (cameraError) throw new AgentCameraLookupError();
  if (!camera) {
    return {
      ok: false,
      status: 404,
      code: 'camera_not_found',
      message: 'Camera not found',
    };
  }
  if (
    camera.organization_id !== agent.organizationId ||
    camera.agent_ref !== agent.agentId ||
    camera.connection_type !== 'rtsp'
  ) {
    return {
      ok: false,
      status: 404,
      code: 'camera_not_found',
      message: 'Camera not found',
    };
  }
  if (camera.status !== 'active' || !hasCurrentClipConsent(camera)) {
    return {
      ok: false,
      status: 409,
      code: 'camera_inactive',
      message: 'Camera is not active',
    };
  }

  if (!camera.room_id) {
    return {
      ok: false,
      status: 409,
      code: 'camera_room_invalid',
      message: 'Camera must be assigned to a monitoring room',
    };
  }
  const { data: rooms, error: roomsError } = await sb
    .from('rooms')
    .select('id, name, organization_id')
    .eq('id', camera.room_id)
    .eq('organization_id', agent.organizationId);
  if (roomsError) throw new AgentCameraLookupError();

  if (
    rooms?.length !== 1 ||
    rooms[0]?.organization_id !== agent.organizationId ||
    isReservedRoomName(rooms[0].name)
  ) {
    return {
      ok: false,
      status: 409,
      code: 'camera_room_invalid',
      message: 'Camera must be assigned to exactly one monitoring room',
    };
  }

  return {
    ok: true,
    camera: {
      cameraId: camera.id,
      organizationId: camera.organization_id,
      agentId: agent.agentId,
      roomId: rooms[0].id,
    },
  };
}
