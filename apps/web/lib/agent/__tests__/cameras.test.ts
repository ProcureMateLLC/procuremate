import { beforeEach, describe, expect, it, vi } from 'vitest';

const { cameraResult, cameraSelectMock, roomsResult, roomEqMock } = vi.hoisted(() => ({
  cameraSelectMock: vi.fn(),
  roomEqMock: vi.fn(),
  cameraResult: vi.fn(),
  roomsResult: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: (table: string) => {
      if (table === 'cameras') {
        const cameraQuery = {
          select: (columns: string) => {
            cameraSelectMock(columns);
            return cameraQuery;
          },
          eq: () => cameraQuery,
          maybeSingle: () => Promise.resolve(cameraResult()),
        };
        return cameraQuery;
      }
      const roomsQuery = {
        select: () => roomsQuery,
        eq: (column: string, value: string) => {
          roomEqMock(column, value);
          return roomsQuery;
        },
        then: (
          resolve: (value: { data: unknown; error: null }) => unknown,
          reject: (reason: unknown) => unknown,
        ) => Promise.resolve(roomsResult()).then(resolve, reject),
      };
      return roomsQuery;
    },
  }),
}));

import {
  AgentCameraLookupError,
  loadOwnedActiveAgentCamera,
  loadOwnedAgentCamera,
} from '../cameras';
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';

const agent = {
  agentId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
};

const cameraId = '44444444-4444-4444-8444-444444444444';
const ownedCamera = {
  id: cameraId,
  organization_id: agent.organizationId,
  agent_ref: agent.agentId,
  room_id: '33333333-3333-4333-8333-333333333333',
  status: 'active',
  connection_type: 'rtsp',
  frame_egress_acknowledged_at: '2026-07-31T12:00:00Z',
  frame_egress_acknowledged_by: '55555555-5555-4555-8555-555555555555',
};

beforeEach(() => {
  cameraResult.mockReset();
  cameraSelectMock.mockReset();
  roomsResult.mockReset();
  roomEqMock.mockReset();
  roomsResult.mockReturnValue({
    data: [
      {
        id: '33333333-3333-4333-8333-333333333333',
        name: 'Pantry',
        organization_id: agent.organizationId,
      },
    ],
    error: null,
  });
});

describe.each([
  ['loadOwnedAgentCamera', loadOwnedAgentCamera],
  ['loadOwnedActiveAgentCamera', loadOwnedActiveAgentCamera],
] as const)('%s ownership boundary', (_name, loadCamera) => {
  it.each(['webcam', 'phone', null, undefined])(
    'hides an otherwise owned camera with connection_type %s',
    async (connectionType) => {
      cameraResult.mockReturnValue({
        data: { ...ownedCamera, connection_type: connectionType },
        error: null,
      });

      await expect(loadCamera(agent, cameraId)).resolves.toEqual({
        ok: false,
        status: 404,
        code: 'camera_not_found',
        message: 'Camera not found',
      });
      expect(cameraSelectMock).toHaveBeenCalledWith(expect.stringContaining('connection_type'));
      expect(roomsResult).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['another organization', { ...ownedCamera, organization_id: 'another-org' }],
    ['another Helper', { ...ownedCamera, agent_ref: 'another-agent' }],
    ['a missing camera', null],
  ])('keeps %s hidden', async (_case, data) => {
    cameraResult.mockReturnValue({ data, error: null });

    await expect(loadCamera(agent, cameraId)).resolves.toMatchObject({
      ok: false,
      status: 404,
      code: 'camera_not_found',
    });
    expect(roomsResult).not.toHaveBeenCalled();
  });

  it('does not turn a failed lookup into a missing camera', async () => {
    cameraResult.mockReturnValue({ data: null, error: { message: 'database unavailable' } });

    await expect(loadCamera(agent, cameraId)).rejects.toBeInstanceOf(AgentCameraLookupError);
    expect(roomsResult).not.toHaveBeenCalled();
  });
});

describe('loadOwnedAgentCamera', () => {
  it('keeps result ownership independent of current activity and consent', async () => {
    cameraResult.mockReturnValue({
      data: {
        ...ownedCamera,
        status: 'paused',
        frame_egress_acknowledged_at: null,
        frame_egress_acknowledged_by: null,
      },
      error: null,
    });

    await expect(loadOwnedAgentCamera(agent, cameraId)).resolves.toEqual({
      ok: true,
      camera: {
        cameraId,
        organizationId: agent.organizationId,
        agentId: agent.agentId,
      },
    });
    expect(roomsResult).not.toHaveBeenCalled();
  });
});

describe('loadOwnedActiveAgentCamera', () => {
  it.each(['44444444-4444-4444-8444-444444444444', '66666666-6666-4666-8666-666666666666'])(
    'accepts owned camera %s alongside other cameras assigned to the same room',
    async (cameraId) => {
      cameraResult.mockReturnValue({
        data: {
          id: cameraId,
          organization_id: agent.organizationId,
          agent_ref: agent.agentId,
          room_id: '33333333-3333-4333-8333-333333333333',
          status: 'active',
          connection_type: 'rtsp',
          frame_egress_consent_version: CAMERA_CLIP_CONSENT_VERSION,
          frame_egress_acknowledged_at: '2026-07-31T12:00:00Z',
          frame_egress_acknowledged_by: '55555555-5555-4555-8555-555555555555',
        },
        error: null,
      });

      await expect(loadOwnedActiveAgentCamera(agent, cameraId)).resolves.toEqual({
        ok: true,
        camera: {
          cameraId,
          organizationId: agent.organizationId,
          agentId: agent.agentId,
          roomId: '33333333-3333-4333-8333-333333333333',
        },
      });
      expect(roomEqMock).toHaveBeenCalledWith('id', '33333333-3333-4333-8333-333333333333');
      expect(roomEqMock).toHaveBeenCalledWith('organization_id', agent.organizationId);
    },
  );

  it('rejects paid inference for a legacy active camera without acknowledgement', async () => {
    cameraResult.mockReturnValue({
      data: {
        id: '44444444-4444-4444-8444-444444444444',
        organization_id: agent.organizationId,
        agent_ref: agent.agentId,
        room_id: '33333333-3333-4333-8333-333333333333',
        status: 'active',
        connection_type: 'rtsp',
        frame_egress_acknowledged_at: null,
        frame_egress_acknowledged_by: null,
      },
      error: null,
    });

    await expect(
      loadOwnedActiveAgentCamera(agent, '44444444-4444-4444-8444-444444444444'),
    ).resolves.toMatchObject({
      ok: false,
      status: 409,
      code: 'camera_inactive',
    });
  });
});

it.each([null, 'clips-old-1'])(
  'refuses paid inference when consent version is %s',
  async (frame_egress_consent_version) => {
    cameraResult.mockReturnValue({
      data: {
        id: 'camera',
        organization_id: agent.organizationId,
        agent_ref: agent.agentId,
        room_id: 'room',
        status: 'active',
        connection_type: 'rtsp',
        frame_egress_acknowledged_at: '2026-10-19T12:00:00Z',
        frame_egress_acknowledged_by: 'owner',
        frame_egress_consent_version,
      },
      error: null,
    });
    expect(await loadOwnedActiveAgentCamera(agent, 'camera')).toMatchObject({
      ok: false,
      status: 409,
      code: 'camera_inactive',
    });
    expect(roomsResult).not.toHaveBeenCalled();
  },
);
