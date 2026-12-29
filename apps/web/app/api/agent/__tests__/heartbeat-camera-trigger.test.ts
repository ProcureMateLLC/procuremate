import { createClient } from '@supabase/supabase-js';
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../heartbeat/route';

const { authenticateAgent, createServiceRoleClient, warn, afterTasks } = vi.hoisted(() => ({
  authenticateAgent: vi.fn(),
  createServiceRoleClient: vi.fn(),
  warn: vi.fn(),
  afterTasks: [] as (() => unknown)[],
}));

// `after()` needs a live Next.js request scope. Collect what the route schedules
// so a test can prove the logging runs only after the response.
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  after: (task: () => unknown) => {
    afterTasks.push(task);
  },
}));
vi.mock('@/lib/agent/auth', () => ({ authenticateAgent }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn().mockResolvedValue(null),
  rateLimiters: { standard: {}, agentTelemetryAlert: {} },
}));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn, info: vi.fn(), alert: vi.fn() },
}));

const agentId = '11111111-1111-4111-a111-111111111111';
const organizationId = '22222222-2222-4222-a222-222222222222';
const ownCamera = '33333333-3333-4333-a333-333333333333';
const foreignCamera = '44444444-4444-4444-a444-444444444444';

let ownedCameraIds: string[];
let cameraReads: URL[];
let failCameraRead: boolean;

function request(body: Record<string, unknown>): NextRequest {
  return new Request('https://app.example/api/agent/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as NextRequest;
}

function placementWarnings() {
  return warn.mock.calls.filter(([message]) =>
    [
      'agent camera view moved',
      'agent camera still palm ignored',
      'agent camera placement events not checked',
    ].includes(message as string),
  );
}

beforeEach(() => {
  afterTasks.length = 0;
  ownedCameraIds = [ownCamera];
  cameraReads = [];
  failCameraRead = false;
  warn.mockReset();
  authenticateAgent.mockResolvedValue({ agentId, organizationId });
  // Exercise the real PostgREST builder; only its network boundary is replaced.
  const client = createClient('https://pm-ws11-t7.invalid', 'synthetic-test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) => Promise.resolve(respond(new Request(input, init))),
    },
  });
  createServiceRoleClient.mockReturnValue(client);
});

// Stands in for PostgREST: owned-camera reads answer from `ownedCameraIds`.
function respond(outgoing: Request): Response {
  const url = new URL(outgoing.url);
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  if (outgoing.method === 'PATCH') return new Response(null, { status: 204 });
  if (url.pathname.endsWith('/rpc/record_agent_health')) return json({});
  if (
    outgoing.method === 'GET' &&
    url.pathname.endsWith('/cameras') &&
    url.searchParams.get('select') === 'id'
  ) {
    cameraReads.push(url);
    if (failCameraRead) return json({ code: '57014', message: 'synthetic timeout' }, 500);
    // Simulate the organization filter; the assertions inspect it as sent.
    const requested = (url.searchParams.get('id') ?? '')
      .replace(/^in\.\(/, '')
      .replace(/\)$/, '')
      .split(',');
    return json(ownedCameraIds.filter((id) => requested.includes(id)).map((id) => ({ id })));
  }
  return json([]);
}

describe('heartbeat placement events', () => {
  it('answers first, then logs a view move for the organization’s own camera once', async () => {
    const response = await POST(request({ camera_counters: { [ownCamera]: { scene_moves: 1 } } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: { heartbeat: 'recorded' } });
    expect(afterTasks).toHaveLength(1);
    expect(cameraReads).toHaveLength(0);
    expect(placementWarnings()).toHaveLength(0);

    await afterTasks[0]!();

    expect(cameraReads).toHaveLength(1);
    const read = cameraReads[0]!;
    expect(read.searchParams.get('organization_id')).toBe(`eq.${organizationId}`);
    expect(read.searchParams.get('connection_type')).toBe('eq.rtsp');
    expect(read.searchParams.get('id')).toBe(`in.(${ownCamera})`);
    expect(placementWarnings()).toEqual([
      [
        'agent camera view moved',
        {
          agent_id: agentId,
          organization_id: organizationId,
          camera_id: ownCamera,
          scene_moves: 1,
        },
      ],
    ]);
  });

  it('logs a still palm with its count', async () => {
    await POST(request({ camera_counters: { [ownCamera]: { static_palms: 2, frames: 9 } } }));
    await afterTasks[0]!();
    expect(placementWarnings()).toEqual([
      [
        'agent camera still palm ignored',
        {
          agent_id: agentId,
          organization_id: organizationId,
          camera_id: ownCamera,
          static_palms: 2,
        },
      ],
    ]);
  });

  it('never logs a camera id that is not this organization’s camera', async () => {
    await POST(
      request({
        camera_counters: {
          [foreignCamera]: { scene_moves: 3, static_palms: 1 },
          [ownCamera]: { frames: 5 },
        },
      }),
    );
    expect(afterTasks).toHaveLength(1);
    await afterTasks[0]!();
    expect(cameraReads[0]!.searchParams.get('id')).toBe(`in.(${foreignCamera})`);
    expect(placementWarnings()).toHaveLength(0);
  });

  it('warns that events were not checked when the camera read fails, and the heartbeat still succeeded', async () => {
    failCameraRead = true;
    const response = await POST(
      request({ camera_counters: { [ownCamera]: { scene_moves: 1, static_palms: 1 } } }),
    );
    expect(response.status).toBe(200);
    await afterTasks[0]!();
    expect(placementWarnings()).toEqual([
      [
        'agent camera placement events not checked',
        { agent_id: agentId, organization_id: organizationId, code: '57014' },
      ],
    ]);
  });

  it('schedules nothing and reads nothing without a placement event', async () => {
    expect(
      (await POST(request({ camera_counters: { [ownCamera]: { frames: 12, scene_moves: 0 } } })))
        .status,
    ).toBe(200);
    expect((await POST(request({}))).status).toBe(200);
    expect(afterTasks).toHaveLength(0);
    expect(cameraReads).toHaveLength(0);
  });

  it('schedules nothing for malformed camera counters', async () => {
    await POST(request({ camera_counters: { [ownCamera]: { Scene_Moves: 1 } } }));
    expect(afterTasks).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      'agent loss counters malformed',
      expect.objectContaining({ fields: ['camera_counters'] }),
    );
  });
});
