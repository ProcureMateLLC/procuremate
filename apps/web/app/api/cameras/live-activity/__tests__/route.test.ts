import { beforeEach, describe, expect, it, vi } from 'vitest';
const { session, client, load, limited, credit } = vi.hoisted(() => ({
  session: vi.fn(),
  client: vi.fn(),
  load: vi.fn(),
  limited: vi.fn(),
  credit: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: client }));
vi.mock('@/lib/cameras/live-activity-load', () => ({ loadCameraLiveActivity: load }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: limited, rateLimiters: { standard: {} } }));
vi.mock('@/lib/ai-credit/balance-load', () => ({ loadCreditState: credit }));
vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: {
    hostedInferenceFor: () => ({ enabled: true, reason: null }),
    minimumVersion: null,
  },
}));
import { GET } from '../route';

const cameraId = '11111111-1111-4111-8111-111111111111';
const actor = { organizationId: 'org-1', userId: 'user-1', role: 'staff' };
const request = (query = `cameraId=${cameraId}`) =>
  new Request(`https://procuremate.test/api/cameras/live-activity?${query}`);
beforeEach(() => {
  vi.resetAllMocks();
  session.mockResolvedValue(actor);
  limited.mockResolvedValue(null);
  client.mockResolvedValue({ from: vi.fn() });
  load.mockResolvedValue({ cameras: [] });
  credit.mockResolvedValue({ blocked: false });
});

describe('GET /api/cameras/live-activity', () => {
  it('allows staff metadata reads using the authenticated org and request cancellation', async () => {
    const req = request();
    const response = await GET(req);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(load).toHaveBeenCalledWith(
      expect.anything(),
      actor.organizationId,
      [cameraId],
      expect.anything(),
      req.signal,
    );
  });
  it('tells the reader when the workspace has no AI credit left to read with', async () => {
    const db = { from: vi.fn() };
    client.mockResolvedValue(db);
    credit.mockResolvedValue({ blocked: true });
    const req = request();
    expect((await GET(req)).status).toBe(200);
    expect(credit).toHaveBeenCalledWith(db, actor.organizationId);
    expect(load).toHaveBeenCalledWith(
      db,
      actor.organizationId,
      [cameraId],
      { hostedInferenceEnabled: true, minimumVersion: null, aiCreditExhausted: true },
      req.signal,
    );
  });
  it('requires session and rate limit before any data read', async () => {
    session.mockResolvedValue(null);
    expect((await GET(request())).status).toBe(401);
    expect(client).not.toHaveBeenCalled();
    session.mockResolvedValue(actor);
    limited.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    expect(load).not.toHaveBeenCalled();
  });
  it.each(['', 'cameraId=not-an-id', Array(33).fill(`cameraId=${cameraId}`).join('&')])(
    'rejects invalid or unbounded input',
    async (query) => {
      expect((await GET(request(query))).status).toBe(422);
      expect(load).not.toHaveBeenCalled();
    },
  );
  it('does not distinguish foreign cameras from missing cameras', async () => {
    load.mockResolvedValue(null);
    expect((await GET(request())).status).toBe(404);
  });
});
