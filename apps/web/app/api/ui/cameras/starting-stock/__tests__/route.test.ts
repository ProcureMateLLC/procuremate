import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraMonitoringError, ClipConsentRequiredError } from '@/lib/cameras/monitoring';
import {
  STARTING_STOCK_NOTICE_NEEDED,
  STARTING_STOCK_REFUSALS,
} from '@/lib/cameras/starting-stock';
import { StartingStockRpcError } from '@/lib/cameras/starting-stock-load';
import type * as StartingStockLoad from '@/lib/cameras/starting-stock-load';
import type * as CameraMonitoring from '@/lib/cameras/monitoring';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  session: vi.fn(),
  csrf: vi.fn(),
  plan: vi.fn(),
  resume: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ rpc: mocks.rpc }) }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: mocks.csrf }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: () => Promise.resolve(null) }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: () => Promise.resolve(null),
}));
vi.mock('@/lib/logger', () => ({
  logger: { warn: mocks.warn, error: vi.fn(), info: vi.fn(), alert: vi.fn() },
}));
vi.mock('@/lib/cameras/starting-stock-load', async (importOriginal) => ({
  ...(await importOriginal<typeof StartingStockLoad>()),
  loadStartingStockPlan: mocks.plan,
}));
vi.mock('@/lib/cameras/monitoring', async (importOriginal) => ({
  ...(await importOriginal<typeof CameraMonitoring>()),
  setCameraMonitoring: mocks.resume,
}));
import { GET, POST } from '../route';

const id = '11111111-1111-4111-a111-111111111111';
const camera = '22222222-2222-4222-a222-222222222222';
const otherCamera = '33333333-3333-4333-a333-333333333333';
const ticket = {
  ticket_id: id,
  room_id: id,
  room_name: 'Pantry',
  expires_at: '2026-10-21T15:30:00.123+00:00',
  server_now: '2026-10-21T15:00:00.123+00:00',
  paused_camera_ids: [camera],
  closed_readings: 0,
  items: [],
};
const receipt = {
  room_id: id,
  request_id: `camera-stock:${id}`,
  line_count: 1,
  applied: [],
  ticket_id: id,
  replayed: false,
  kept_count: 0,
  closed_readings: 0,
  paused_camera_ids: [camera, otherCamera],
  pause_unconfirmed: false,
};
const counted = { inventory_item_id: id, counted_quantity: 0 };
const kept = { inventory_item_id: camera, keep_recorded: true };

function post(body: unknown) {
  return new Request('https://example.test/api/ui/cameras/starting-stock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
function get(query = `camera_id=${camera}`) {
  return new Request(`https://example.test/api/ui/cameras/starting-stock?${query}`);
}
async function errorOf(response: Response) {
  return ((await response.json()) as { error: { message: string; code: string } }).error;
}
const confirm = (extra: Record<string, unknown> = {}) =>
  post({ action: 'confirm', ticket_id: id, lines: [counted], resume: true, ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.csrf.mockReturnValue(null);
  mocks.session.mockResolvedValue({ role: 'owner', userId: 'owner', organizationId: 'org' });
  mocks.rpc.mockResolvedValue({ data: ticket, error: null });
  mocks.plan.mockResolvedValue({ state: 'ready' });
  mocks.resume.mockResolvedValue({});
});

describe('GET the count plan', () => {
  it('loads the plan for the session organization', async () => {
    const response = await GET(get());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: { state: 'ready' } });
    expect(mocks.plan).toHaveBeenCalledWith(expect.anything(), 'org', camera);
  });

  it('requires an authenticated administrator', async () => {
    mocks.session.mockResolvedValue(null);
    expect((await GET(get())).status).toBe(401);
    mocks.session.mockResolvedValue({ role: 'staff', userId: 'staff', organizationId: 'org' });
    const response = await GET(get());
    expect(response.status).toBe(403);
    expect((await errorOf(response)).message).toBe('Only an admin can set starting stock.');
    expect(mocks.plan).not.toHaveBeenCalled();
  });

  it('rejects a missing or malformed camera id', async () => {
    expect((await GET(get(''))).status).toBe(422);
    expect((await GET(get('camera_id=shelf'))).status).toBe(422);
    expect(mocks.plan).not.toHaveBeenCalled();
  });

  it('maps a database refusal by its prefix', async () => {
    mocks.plan.mockRejectedValue(new StartingStockRpcError('not found: camera'));
    expect((await GET(get())).status).toBe(404);
    mocks.plan.mockRejectedValue(new StartingStockRpcError('forbidden: capability'));
    expect((await GET(get())).status).toBe(403);
  });
});

describe('POST start', () => {
  it.each([true, false])('passes discard_waiting=%s to the start RPC', async (discard) => {
    const response = await POST(
      post({ action: 'start', camera_id: camera, discard_waiting: discard }),
    );
    expect(response.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('start_camera_stock_count', {
      p_camera: camera,
      p_discard_waiting: discard,
    });
    expect(((await response.json()) as { data: unknown }).data).toEqual(ticket);
  });

  it('words a refusal plainly and keeps its status', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { message: 'conflict: review pending movements first' },
    });
    const response = await POST(
      post({ action: 'start', camera_id: camera, discard_waiting: false }),
    );
    expect(response.status).toBe(409);
    expect(await errorOf(response)).toEqual({
      message: STARTING_STOCK_REFUSALS.waiting,
      code: 'conflict',
    });
  });

  it('treats a ticket off its contract as a server fault', async () => {
    mocks.rpc.mockResolvedValue({ data: { ticket_id: id }, error: null });
    expect(
      (await POST(post({ action: 'start', camera_id: camera, discard_waiting: false }))).status,
    ).toBe(500);
  });

  it('no longer accepts the old prepare action', async () => {
    expect((await POST(post({ action: 'prepare', camera_id: camera }))).status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

describe('POST confirm', () => {
  beforeEach(() => {
    mocks.rpc.mockResolvedValue({ data: receipt, error: null });
  });

  it('accepts counted and kept lines and always calls the three-argument save', async () => {
    const response = await POST(
      post({ action: 'confirm', ticket_id: id, lines: [counted, kept], resume: false }),
    );
    expect(response.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('commit_camera_stock_review', {
      p_ticket: id,
      p_lines: [counted, kept],
      p_accept_unconfirmed: false,
    });
    expect(mocks.resume).not.toHaveBeenCalled();
  });

  it('passes Save anyway through', async () => {
    await POST(confirm({ accept_unconfirmed: true }));
    expect(mocks.rpc).toHaveBeenCalledWith(
      'commit_camera_stock_review',
      expect.objectContaining({ p_accept_unconfirmed: true }),
    );
  });

  it.each([
    [{ inventory_item_id: id, counted_quantity: 1, keep_recorded: true }],
    [{ inventory_item_id: id, keep_recorded: false }],
    [{ inventory_item_id: id }],
    [{ inventory_item_id: id, counted_quantity: -1 }],
    [{ inventory_item_id: id, counted_quantity: 0.5 }],
    [{ inventory_item_id: id, counted_quantity: 2147483648 }],
  ])('rejects the line %o before a write', async (line) => {
    expect((await POST(confirm({ lines: [line] }))).status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('accepts 500 lines and rejects 501', async () => {
    const lines = (n: number) => Array.from({ length: n }, () => counted);
    expect((await POST(confirm({ lines: lines(500) }))).status).toBe(200);
    mocks.rpc.mockClear();
    expect((await POST(confirm({ lines: lines(501) }))).status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('starts again exactly the cameras the count paused', async () => {
    const response = await POST(confirm());
    expect(response.status).toBe(200);
    expect(mocks.resume.mock.calls.map((call: unknown[]) => call.slice(1, 4))).toEqual([
      ['org', camera, 'active'],
      ['org', otherCamera, 'active'],
    ]);
    expect(await response.json()).toEqual({
      ok: true,
      data: {
        receipt: {
          ticket_id: id,
          replayed: false,
          kept_count: 0,
          closed_readings: 0,
          paused_camera_ids: [camera, otherCamera],
          pause_unconfirmed: false,
        },
        resumeFailures: [],
      },
    });
  });

  it('resumes again on a replayed receipt', async () => {
    mocks.rpc.mockResolvedValue({ data: { ...receipt, replayed: true }, error: null });
    await POST(confirm());
    expect(mocks.resume).toHaveBeenCalledTimes(2);
  });

  it('points a camera refused for its clip notice at the Start the camera button', async () => {
    mocks.resume.mockRejectedValueOnce(new ClipConsentRequiredError());
    const response = await POST(confirm());
    const { data } = (await response.json()) as {
      data: { resumeFailures: { cameraId: string; message: string }[] };
    };
    expect(data.resumeFailures[0]).toEqual({
      cameraId: camera,
      message: STARTING_STOCK_NOTICE_NEEDED,
    });
    expect(STARTING_STOCK_NOTICE_NEEDED).toContain('Press Start the camera below');
  });

  it('reports a resume refusal without failing the saved count', async () => {
    mocks.resume
      .mockRejectedValueOnce(new CameraMonitoringError('conflict: camera is retired'))
      .mockRejectedValueOnce(new Error('socket hang up'));
    const response = await POST(confirm());
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as {
      data: { resumeFailures: { cameraId: string; message: string }[] };
    };
    expect(data.resumeFailures).toEqual([
      { cameraId: camera, message: 'Camera is retired' },
      { cameraId: otherCamera, message: 'The camera could not start again.' },
    ]);
    expect(mocks.warn).toHaveBeenCalledWith('starting stock resume failed', {
      camera_id: otherCamera,
    });
  });

  it.each([
    ['conflict: stock review expired', 409, STARTING_STOCK_REFUSALS.expired],
    ['conflict: camera has not confirmed the pause', 409, STARTING_STOCK_REFUSALS.pauseUnconfirmed],
    ['invalid: confirm every current item once', 422, STARTING_STOCK_REFUSALS.itemsChanged],
  ])('rewrites the refusal %s', async (message, status, sentence) => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message } });
    const response = await POST(confirm());
    expect(response.status).toBe(status);
    expect((await errorOf(response)).message).toBe(sentence);
    expect(mocks.resume).not.toHaveBeenCalled();
  });
});

describe('POST guards', () => {
  it('requires an authenticated administrator', async () => {
    mocks.session.mockResolvedValue(null);
    expect((await POST(confirm())).status).toBe(401);
    mocks.session.mockResolvedValue({ role: 'staff' });
    expect((await POST(confirm())).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('respects the CSRF refusal', async () => {
    mocks.csrf.mockReturnValue(new Response(null, { status: 403 }));
    expect((await POST(confirm())).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('does not accept images in the cloud contract', async () => {
    expect(
      (
        await POST(
          post({ action: 'start', camera_id: camera, discard_waiting: false, image: 'pixels' }),
        )
      ).status,
    ).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
