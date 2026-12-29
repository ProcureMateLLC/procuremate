import { describe, expect, it } from 'vitest';
import { monitoringConfigRevision } from '@/lib/cameras/monitoring-area';
import { loadCaptureContext } from '../capture-context';

const ROOM = '11111111-1111-4111-8111-111111111111';
const CAMERA = '22222222-2222-4222-8222-222222222222';
const BOX = { x: 0.2, y: 0.2, width: 0.6, height: 0.6 };

function fakeSb(cameras: { id: string; connection_type: string }[]) {
  const reads: { table: string; columns: string }[] = [];
  const result = (table: string) =>
    table === 'rooms'
      ? { data: { id: ROOM, cameras, camera_stock_state: null }, error: null }
      : { data: { bounding_box: BOX, created_at: '2026-10-01T00:00:00Z' }, error: null };
  const from = (table: string) => {
    const read = { table, columns: '' };
    reads.push(read);
    const chain = {
      select: (columns: string) => {
        read.columns = columns;
        return chain;
      },
      eq: () => chain,
      order: () => chain,
      limit: () => chain,
      maybeSingle: () => Promise.resolve(result(table)),
    };
    return chain;
  };
  return { sb: { from } as never, reads };
}

const args = {
  organizationId: 'org-1',
  cameraId: CAMERA,
  roomId: ROOM,
  configRevision: monitoringConfigRevision(ROOM, BOX, undefined),
};

describe('loadCaptureContext', () => {
  it('counts the network cameras that hold the room, never a retired browser camera', async () => {
    const { sb, reads } = fakeSb([
      { id: CAMERA, connection_type: 'rtsp' },
      { id: 'browser', connection_type: 'webcam' },
    ]);
    const context = await loadCaptureContext(sb, args);
    expect(context).toMatchObject({ ok: true, networkCameraCount: 1 });
    expect(reads.find((read) => read.table === 'rooms')?.columns).toContain(
      'cameras!cameras_room_same_organization_fkey(id, connection_type)',
    );
  });

  it('counts a second network camera in the room, paused or not', async () => {
    const { sb } = fakeSb([
      { id: CAMERA, connection_type: 'rtsp' },
      { id: 'other', connection_type: 'rtsp' },
    ]);
    expect(await loadCaptureContext(sb, args)).toMatchObject({ ok: true, networkCameraCount: 2 });
  });
});
