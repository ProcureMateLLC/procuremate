import { describe, expect, it, vi } from 'vitest';
import { listLocations } from '../reads';

interface QueryState {
  cursor: string | null;
}

function makeRoomsClient(rows: Record<string, unknown>[], errorPage?: number) {
  const calls: { method: string; args: unknown[] }[] = [];
  let pageNumber = 0;
  const from = vi.fn(() => {
    const state: QueryState = { cursor: null };
    const builder: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'order', 'limit'] as const) {
      builder[method] = vi.fn((...args: unknown[]) => {
        calls.push({ method, args });
        return builder;
      });
    }
    builder.gt = vi.fn((column: string, value: string) => {
      state.cursor = value;
      calls.push({ method: 'gt', args: [column, value] });
      return builder;
    });
    builder.then = (onFulfilled: (value: unknown) => unknown) => {
      pageNumber += 1;
      const start = state.cursor
        ? rows.findIndex((candidate) => candidate.id === state.cursor) + 1
        : 0;
      const response =
        pageNumber === errorPage
          ? { data: null, error: { message: 'rooms unavailable' } }
          : { data: rows.slice(start, start + 500), error: null };
      return Promise.resolve(response).then(onFulfilled);
    };
    return builder;
  });
  return { sb: { from } as never, calls };
}

function room(index: number, camera: unknown = null) {
  return {
    id: `room-${String(index).padStart(4, '0')}`,
    name: `Room ${index}`,
    location_id: 'building-1',
    sort_order: index,
    cameras: camera == null ? [] : Array.isArray(camera) ? camera : [{ id: 'camera-1', ...camera }],
  };
}

describe('listLocations', () => {
  it('keeps room coverage aligned with pending resume and preserves last frame history', async () => {
    const resumed = new Date().toISOString();
    const before = new Date(Date.parse(resumed) - 1).toISOString();
    const after = new Date(Date.parse(resumed) + 1).toISOString();
    const base = {
      status: 'active',
      connection_type: 'rtsp',
      device_info: { monitoring_resumed_at: resumed },
    };
    const { sb } = makeRoomsClient([
      room(0, { ...base, last_seen_at: before }),
      room(1, { ...base, last_seen_at: resumed }),
      room(2, { ...base, last_seen_at: after }),
      room(3, { ...base, last_seen_at: after, device_info: { monitoring_resumed_at: null } }),
    ]);
    const result = await listLocations(sb, 'org-1');
    expect(result.map((row) => row.cameraLive)).toEqual([false, false, true, false]);
    expect(result[0]?.cameraLastSeenAt).toBe(before);
  });
  it('keyset-pages every room and repeats the organization predicate', async () => {
    const rows = Array.from({ length: 501 }, (_, index) => room(index));
    const { sb, calls } = makeRoomsClient(rows);

    const result = await listLocations(sb, 'org-1');

    expect(result).toHaveLength(501);
    expect(calls).toContainEqual({
      method: 'select',
      args: [
        'id, name, location_id, sort_order, cameras!cameras_room_same_organization_fkey(id,status,connection_type,last_seen_at,last_capture_failure_at,device_info)',
      ],
    });
    expect(calls).toContainEqual({ method: 'gt', args: ['id', 'room-0499'] });
    expect(
      calls.filter(
        (call) =>
          call.method === 'eq' && call.args[0] === 'organization_id' && call.args[1] === 'org-1',
      ),
    ).toHaveLength(2);
  });

  const freshHeartbeat = () => new Date().toISOString();

  it('removes interrupted video from room coverage until a newer frame is decoded', async () => {
    const seen = freshHeartbeat();
    const earlier = new Date(Date.parse(seen) - 1).toISOString();
    const base = { status: 'active', connection_type: 'rtsp', last_seen_at: seen };
    const { sb } = makeRoomsClient([
      room(0, { ...base, last_capture_failure_at: seen }),
      room(1, { ...base, last_capture_failure_at: earlier }),
      room(2, { ...base, last_capture_failure_at: null }),
      room(3, { ...base, last_seen_at: null, last_capture_failure_at: seen }),
      room(4, [
        { id: 'failed', ...base, last_capture_failure_at: seen },
        { id: 'working', ...base },
      ]),
    ]);

    const result = await listLocations(sb, 'org-1');

    expect(result.map((row) => row.cameraLive)).toEqual([false, true, true, false, true]);
    expect(result[0]).toMatchObject({ cameraLastSeenAt: seen, cameraRetired: false });
    expect(result[4]?.cameraIds).toEqual(['failed', 'working']);
  });

  it.each([
    [{ status: 'active', last_seen_at: freshHeartbeat() }, true],
    [[{ status: 'active', last_seen_at: freshHeartbeat() }], true],
    [[], false],
    [
      [
        { status: 'active', last_seen_at: freshHeartbeat() },
        { status: 'active', last_seen_at: freshHeartbeat() },
      ],
      true,
    ],
  ])('recognizes any live camera in the room %#', async (camera, expectedLive) => {
    const { sb } = makeRoomsClient([room(0, camera)]);

    const [result] = await listLocations(sb, 'org-1');

    expect(result?.cameraLive).toBe(expectedLive);
    expect(result?.buildingId).toBe('building-1');
  });

  it.each([
    // Live needs status AND a heartbeat within the 15-minute staleness window —
    // an 'active' camera whose helper PC went dark days ago is not live.
    ['fresh heartbeat', { status: 'active', last_seen_at: freshHeartbeat() }, true],
    [
      'stale heartbeat',
      { status: 'active', last_seen_at: new Date(Date.now() - 16 * 60_000).toISOString() },
      false,
    ],
    ['no heartbeat yet', { status: 'active', last_seen_at: null }, false],
    ['paused despite fresh heartbeat', { status: 'paused', last_seen_at: freshHeartbeat() }, false],
  ])('cameraLive requires an active camera with a %s', async (_label, camera, expectedLive) => {
    const { sb } = makeRoomsClient([room(0, camera)]);

    const [result] = await listLocations(sb, 'org-1');

    expect(result?.cameraLive).toBe(expectedLive);
  });

  it('preserves every camera id and takes the latest heartbeat across them', async () => {
    const { sb } = makeRoomsClient([
      room(0, [
        { id: 'camera-1', status: 'paused', last_seen_at: '2026-08-17T12:00:00.000Z' },
        { id: 'camera-2', status: 'active', last_seen_at: '2026-08-17T13:00:00.000Z' },
        { id: 'camera-3', status: 'active', last_seen_at: null },
      ]),
    ]);
    const [result] = await listLocations(sb, 'org-1');
    expect(result?.cameraIds).toEqual(['camera-1', 'camera-2', 'camera-3']);
    expect(result?.cameraLastSeenAt).toBe('2026-08-17T13:00:00.000Z');
  });

  it('leaves a retired browser camera out of the room’s camera state', async () => {
    // Browser capture was retired: a webcam that is not live never will be, and the
    // camera hub calls it Retired, so its stale heartbeat must not read as Offline.
    const { sb } = makeRoomsClient([
      room(0, [
        {
          id: 'camera-1',
          status: 'active',
          connection_type: 'webcam',
          last_seen_at: '2026-08-17T12:00:00.000Z',
        },
      ]),
    ]);

    const [result] = await listLocations(sb, 'org-1');

    expect(result?.cameraIds).toEqual(['camera-1']);
    expect(result?.cameraLive).toBe(false);
    expect(result?.cameraLastSeenAt).toBeNull();
    // ...but the room still has it, so it must not read "No camera" either.
    expect(result?.cameraRetired).toBe(true);
  });

  it('still counts a browser camera that reported a frame just now', async () => {
    const seen = freshHeartbeat();
    const { sb } = makeRoomsClient([
      room(0, { status: 'active', connection_type: 'phone', last_seen_at: seen }),
    ]);

    const [result] = await listLocations(sb, 'org-1');

    expect(result?.cameraLive).toBe(true);
    expect(result?.cameraLastSeenAt).toBe(seen);
    expect(result?.cameraRetired).toBe(false);
  });

  it('carries the camera heartbeat into the room model', async () => {
    const { sb } = makeRoomsClient([
      room(0, { status: 'active', last_seen_at: '2026-08-17T12:00:00.000Z' }),
    ]);

    const [result] = await listLocations(sb, 'org-1');

    expect(result?.cameraLastSeenAt).toBe('2026-08-17T12:00:00.000Z');
  });

  it('propagates a later page error', async () => {
    const { sb } = makeRoomsClient(
      Array.from({ length: 501 }, (_, index) => room(index)),
      2,
    );

    await expect(listLocations(sb, 'org-1')).rejects.toThrow('rooms unavailable');
  });
});
