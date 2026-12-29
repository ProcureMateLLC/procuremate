import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import { CameraMonitoringError, setCameraMonitoring } from '../monitoring';

const CAMERA = '11111111-1111-4111-8111-111111111111';
const SIBLING = '22222222-2222-4222-8222-222222222222';

interface Row {
  connection_type: string;
  frame_egress_acknowledged_at: string | null;
  frame_egress_acknowledged_by: string | null;
  frame_egress_consent_version: string | null;
  id: string;
  status: string;
  rooms: { name: string; cameras: { id: string; created_at: string }[] } | null;
}

interface Result {
  data: Row | null;
  error: { message: string } | null;
}

function row(over: Partial<Row> = {}): Row {
  return {
    id: CAMERA,
    connection_type: 'rtsp',
    frame_egress_acknowledged_at: '2026-10-19T00:00:00Z',
    frame_egress_acknowledged_by: 'owner',
    frame_egress_consent_version: CAMERA_CLIP_CONSENT_VERSION,
    status: 'paused',
    rooms: {
      name: 'Pantry',
      cameras: [
        { id: CAMERA, created_at: '2026-09-01T00:00:00.000Z' },
        { id: SIBLING, created_at: '2026-09-02T00:00:00.000Z' },
      ],
    },
    ...over,
  };
}

/**
 * A Supabase double that records what the seam asked for. Every builder step
 * returns the same chain, so the assertions are about the calls themselves —
 * which RPC, which columns, which org filter — not about call order.
 */
function makeSb(read: Result, rpc: { data: unknown; error: { message: string } | null }) {
  const calls = {
    rpc: [] as { name: string; args: unknown }[],
    update: [] as unknown[],
    eq: [] as [string, unknown][],
    select: [] as string[],
  };
  const chain: Record<string, unknown> = {
    single: vi.fn(() => Promise.resolve(read)),
    maybeSingle: vi.fn(() => Promise.resolve(read)),
  };
  chain.update = vi.fn((patch: unknown) => {
    calls.update.push(patch);
    return chain;
  });
  chain.select = vi.fn((columns: string) => {
    calls.select.push(columns);
    return chain;
  });
  chain.eq = vi.fn((column: string, value: unknown) => {
    calls.eq.push([column, value]);
    return chain;
  });
  const sb = {
    from: vi.fn(() => chain),
    rpc: vi.fn((name: string, args: unknown) => {
      calls.rpc.push({ name, args });
      return Promise.resolve(rpc);
    }),
  };
  return { sb: sb as unknown as Parameters<typeof setCameraMonitoring>[0], calls };
}

const NO_RPC = { data: null, error: null };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('setCameraMonitoring — pause', () => {
  it('pauses with a plain org-scoped update, never through the activation RPC', async () => {
    const { sb, calls } = makeSb({ data: row({ status: 'paused' }), error: null }, NO_RPC);

    const result = await setCameraMonitoring(sb, 'org-1', CAMERA, 'paused');

    expect(calls.update).toEqual([{ status: 'paused' }]);
    expect(calls.eq).toContainEqual(['id', CAMERA]);
    expect(calls.eq).toContainEqual(['organization_id', 'org-1']);
    expect(calls.rpc).toEqual([]);
    expect(result.status).toBe('paused');
  });

  it('names the camera from its room, numbered, rather than from the stored label', async () => {
    const { sb } = makeSb({ data: row(), error: null }, NO_RPC);

    const result = await setCameraMonitoring(sb, 'org-1', CAMERA, 'paused');

    expect(result).toEqual({ id: CAMERA, status: 'paused', label: 'Pantry 1' });
  });

  it('calls a camera with no room the unassigned camera', async () => {
    const { sb } = makeSb({ data: row({ rooms: null }), error: null }, NO_RPC);

    const result = await setCameraMonitoring(sb, 'org-1', CAMERA, 'paused');

    expect(result.label).toBe('Unassigned camera');
  });

  it('lets a database fault through untouched so the caller can treat it as a fault', async () => {
    const fault = { message: 'JSON object requested, multiple (or no) rows returned' };
    const { sb } = makeSb({ data: null, error: fault }, NO_RPC);

    await expect(setCameraMonitoring(sb, 'org-1', CAMERA, 'paused')).rejects.toBe(fault);
  });
});

describe('setCameraMonitoring — resume', () => {
  it('resumes only through resume_camera_monitoring, with no direct status write', async () => {
    const { sb, calls } = makeSb({ data: row({ status: 'active' }), error: null }, NO_RPC);

    await setCameraMonitoring(sb, 'org-1', CAMERA, 'active');

    expect(calls.rpc).toEqual([
      { name: 'resume_camera_monitoring', args: { p_camera_id: CAMERA } },
    ]);
    expect(calls.update).toEqual([]);
  });

  it('reports the row as it stands after the RPC, not the state that was asked for', async () => {
    // A concurrent pause between the RPC and this read is the reason the status
    // is read back at all: the caller's receipt must not claim a resume stuck.
    const { sb, calls } = makeSb({ data: row({ status: 'paused' }), error: null }, NO_RPC);

    const result = await setCameraMonitoring(sb, 'org-1', CAMERA, 'active');

    expect(result.status).toBe('paused');
    expect(calls.eq).toContainEqual(['organization_id', 'org-1']);
  });

  it('carries the database refusal sentence on a typed error', async () => {
    const { sb, calls } = makeSb(
      { data: row(), error: null },
      {
        data: null,
        error: { message: 'forbidden: camera helper is not paired to this organization' },
      },
    );

    await expect(setCameraMonitoring(sb, 'org-1', CAMERA, 'active')).rejects.toThrow(
      CameraMonitoringError,
    );
    await expect(setCameraMonitoring(sb, 'org-1', CAMERA, 'active')).rejects.toThrow(
      'forbidden: camera helper is not paired to this organization',
    );
    // The refusal stops before the read-back: nothing changed, nothing to report.
    expect(calls.select).toHaveLength(2);
    expect(calls.select.every((columns) => !columns.includes('rooms!'))).toBe(true);
  });

  it('refuses with a sentence even when the driver gives no message', async () => {
    const { sb } = makeSb({ data: row(), error: null }, { data: null, error: { message: '' } });

    await expect(setCameraMonitoring(sb, 'org-1', CAMERA, 'active')).rejects.toThrow(
      CameraMonitoringError,
    );
  });
});

describe('current clip consent before resume', () => {
  it.each([null, 'clips-old-1'])(
    'refuses RTSP consent version %s without resuming',
    async (version) => {
      const { sb, calls } = makeSb(
        { data: row({ frame_egress_consent_version: version }), error: null },
        NO_RPC,
      );
      await expect(setCameraMonitoring(sb, 'org-1', CAMERA, 'active')).rejects.toThrow(
        'conflict: confirm how camera clips are used before resuming this camera.',
      );
      expect(calls.rpc).toEqual([]);
      expect(calls.eq).toContainEqual(['organization_id', 'org-1']);
    },
  );
  it('can pause without current consent', async () => {
    const { sb, calls } = makeSb(
      { data: row({ frame_egress_consent_version: null }), error: null },
      NO_RPC,
    );
    expect((await setCameraMonitoring(sb, 'org-1', CAMERA, 'paused')).status).toBe('paused');
    expect(calls.rpc).toEqual([]);
  });
  it('answers a missing or foreign camera as not found, before calling resume', async () => {
    const { sb, calls } = makeSb({ data: null, error: null }, NO_RPC);
    const refusal = setCameraMonitoring(sb, 'org-1', CAMERA, 'active');
    await expect(refusal).rejects.toBeInstanceOf(CameraMonitoringError);
    await expect(refusal).rejects.toThrow('not found: camera');
    expect(calls.rpc).toEqual([]);
  });
  it('fails closed on a consent read error before calling resume', async () => {
    const fault = { message: 'database unavailable' };
    const { sb, calls } = makeSb({ data: null, error: fault }, NO_RPC);
    await expect(setCameraMonitoring(sb, 'org-1', CAMERA, 'active')).rejects.toBe(fault);
    expect(calls.rpc).toEqual([]);
  });
});
