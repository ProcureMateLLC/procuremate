import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const sessionMock = vi.hoisted(() => vi.fn());
const loadMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ from: vi.fn() }),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: sessionMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/inventory/timeline-load', () => ({ loadItemTimeline: loadMock }));

import { GET } from '../timeline/route';

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const req = () => new Request('http://test/', { method: 'GET' }) as unknown as NextRequest;

beforeEach(() => {
  sessionMock.mockReset();
  loadMock.mockReset();
  sessionMock.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1', role: 'staff' });
});

describe('GET /api/inventory/[id]/timeline', () => {
  it('401 when unauthenticated', async () => {
    sessionMock.mockResolvedValueOnce(null);
    const res = await GET(req(), ctx('11111111-1111-4111-8111-111111111111'));
    expect(res.status).toBe(401);
  });

  it('404 when the item is not in the org', async () => {
    loadMock.mockResolvedValueOnce(null);
    const res = await GET(req(), ctx('11111111-1111-4111-8111-111111111111'));
    expect(res.status).toBe(404);
    expect(loadMock).toHaveBeenCalledWith(
      expect.anything(),
      'o-1',
      '11111111-1111-4111-8111-111111111111',
    );
  });

  it('404 without touching the loader when the id is not a uuid (PM-280 guard)', async () => {
    // A stray non-uuid segment must 404 at the guard, never reach a uuid-typed
    // query and 500 with "invalid input syntax for type uuid".
    const res = await GET(req(), ctx('attribution'));
    expect(res.status).toBe(404);
    expect(loadMock).not.toHaveBeenCalled();
  });

  it('200 with the events envelope (readable by staff)', async () => {
    const events = [{ id: 'c1', type: 'received', delta: 5, before: 10, after: 15 }];
    loadMock.mockResolvedValueOnce(events);
    const res = await GET(req(), ctx('11111111-1111-4111-8111-111111111111'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, data: { events } });
  });
});
