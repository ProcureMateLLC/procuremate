import { describe, expect, it, vi } from 'vitest';
import { assignCameraToRoom } from '../room-assignment';

const CAMERA_ID = '11111111-1111-4111-8111-111111111111';
const ROOM_ID = '22222222-2222-4222-8222-222222222222';
const ORGANIZATION_ID = 'org-1';

function database(connectionType: string | null = 'rtsp', readError: string | null = null) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    maybeSingle: vi.fn().mockResolvedValue({
      data: connectionType === null ? null : { connection_type: connectionType },
      error: readError === null ? null : { message: readError },
    }),
  };
  const from = vi.fn(() => query);
  const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
  const sb = { from, rpc } as unknown as Parameters<typeof assignCameraToRoom>[0];
  return { sb, from, query, rpc };
}

describe('assignCameraToRoom', () => {
  it.each(['webcam', 'phone'])('refuses a retired %s without writing', async (connectionType) => {
    const { sb, rpc } = database(connectionType);

    await expect(assignCameraToRoom(sb, ORGANIZATION_ID, CAMERA_ID, ROOM_ID)).resolves.toEqual({
      kind: 'retired',
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('reads the camera in its organization and assigns through only set_room_camera', async () => {
    const { sb, from, query, rpc } = database();

    await expect(assignCameraToRoom(sb, ORGANIZATION_ID, CAMERA_ID, ROOM_ID)).resolves.toEqual({
      kind: 'assigned',
    });
    expect(from).toHaveBeenCalledExactlyOnceWith('cameras');
    expect(query.select).toHaveBeenCalledExactlyOnceWith('connection_type');
    expect(query.eq.mock.calls).toEqual([
      ['organization_id', ORGANIZATION_ID],
      ['id', CAMERA_ID],
    ]);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('set_room_camera', {
      p_id: ROOM_ID,
      p_camera_id: CAMERA_ID,
    });
  });

  it('preserves a guarded RPC rejection as an Error with its database message', async () => {
    const { sb, rpc } = database();
    const message =
      "conflict: review this camera's pending detections before moving or removing it";
    rpc.mockResolvedValue({ data: null, error: { message } });

    await expect(assignCameraToRoom(sb, ORGANIZATION_ID, CAMERA_ID, ROOM_ID)).rejects.toThrow(
      new Error(message),
    );
  });

  it('throws a read error before writing', async () => {
    const { sb, rpc } = database('rtsp', 'camera lookup failed');

    await expect(assignCameraToRoom(sb, ORGANIZATION_ID, CAMERA_ID, ROOM_ID)).rejects.toThrow(
      new Error('camera lookup failed'),
    );
    expect(rpc).not.toHaveBeenCalled();
  });

  it('leaves a missing or foreign camera to the tenant-checking RPC', async () => {
    const { sb, rpc } = database(null);
    rpc.mockResolvedValue({ data: null, error: { message: 'forbidden: camera not found in org' } });

    await expect(assignCameraToRoom(sb, ORGANIZATION_ID, CAMERA_ID, ROOM_ID)).rejects.toThrow(
      'forbidden: camera not found in org',
    );
    expect(rpc).toHaveBeenCalledExactlyOnceWith('set_room_camera', {
      p_id: ROOM_ID,
      p_camera_id: CAMERA_ID,
    });
  });
});
