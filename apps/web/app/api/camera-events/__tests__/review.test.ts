import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const rpcMock = vi.fn();
const fromMock = vi.fn();
const hasCapabilityMock = vi.hoisted(() => vi.fn());
const requireUnlockedWorkspaceMock = vi.hoisted(() => vi.fn());
const scheduleRefreshMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/notifications/review-alert', () => ({
  scheduleReviewNoticeRefresh: scheduleRefreshMock,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock, from: fromMock }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => Promise.resolve({ userId: 'u-1', organizationId: 'o-1' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: hasCapabilityMock }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: requireUnlockedWorkspaceMock,
}));

import { POST } from '../[id]/review/route';

beforeEach(() => {
  rpcMock.mockReset();
  fromMock.mockReset();
  hasCapabilityMock.mockReset().mockResolvedValue(true);
  requireUnlockedWorkspaceMock.mockReset().mockResolvedValue(null);
  scheduleRefreshMock.mockReset();
});

function storedEvent(status: string, organizationId = 'o-1') {
  const row = { id: 'e-1', organization_id: organizationId, status };
  const filters = new Map<string, unknown>();
  const select = vi.fn();
  const query = {
    eq: vi.fn((key: string, value: unknown) => {
      filters.set(key, value);
      return query;
    }),
    select,
  };
  const update = vi.fn((patch: Partial<typeof row>) => {
    select.mockImplementation(() => {
      const matches = [...filters].every(([key, value]) => row[key as keyof typeof row] === value);
      if (matches) Object.assign(row, patch);
      return Promise.resolve({ data: matches ? [{ id: row.id }] : [], error: null });
    });
    return query;
  });
  fromMock.mockReturnValue({ update });
  return { row, filters, update, query };
}

function rejectRequest() {
  return new Request('http://test/api/camera-events/e-1/review', {
    method: 'POST',
    body: JSON.stringify({ detections: [], status: 'rejected' }),
  }) as unknown as NextRequest;
}

describe('POST /api/camera-events/[id]/review', () => {
  it.each([
    { detections: [], status: 'rejected' },
    { detections: [{ inventory_item_id: 'i-1', quantity: 5, confidence: 0.9 }] },
  ])('refuses a locked workspace before an event decision: %o', async (body) => {
    requireUnlockedWorkspaceMock.mockResolvedValueOnce(new Response(null, { status: 402 }));
    const req = new Request('http://test/api/camera-events/e-1/review', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    const res = await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: 'e-1' }),
    });

    expect(res.status).toBe(402);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(fromMock).not.toHaveBeenCalled();
    expect(hasCapabilityMock).not.toHaveBeenCalled();
  });

  it('calls accept_vision_detection with the camera event id and detections', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request('http://test/api/camera-events/e-1/review', {
      method: 'POST',
      body: JSON.stringify({
        detections: [{ inventory_item_id: 'i-1', quantity: 5, confidence: 0.9 }],
      }),
    });
    const res = await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: 'e-1' }),
    });
    expect(rpcMock).toHaveBeenCalledWith('accept_vision_detection', {
      p_camera_event: 'e-1',
      p_detections: [{ inventory_item_id: 'i-1', quantity: 5, confidence: 0.9 }],
    });
    expect(res.status).toBe(200);
  });

  it('returns 422 when detections is missing', async () => {
    const req = new Request('http://test/api/camera-events/e-1/review', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const res = await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: 'e-1' }),
    });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });

  it('marks the camera event rejected when body has status:rejected + empty detections', async () => {
    const event = storedEvent('needs_review');
    const res = await POST(rejectRequest(), {
      params: Promise.resolve({ id: 'e-1' }),
    });

    expect(hasCapabilityMock).toHaveBeenCalledWith(expect.anything(), 'u-1', 'vision.accept');
    expect(rpcMock).not.toHaveBeenCalled();
    expect(fromMock).toHaveBeenCalledWith('camera_events');
    expect(event.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'rejected', reviewed_by: 'u-1' }),
    );
    expect(event.filters).toEqual(
      new Map([
        ['id', 'e-1'],
        ['organization_id', 'o-1'],
        ['status', 'needs_review'],
      ]),
    );
    expect(event.row.status).toBe('rejected');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { status: 'rejected' } });
  });

  it.each(['approved', 'rejected'])(
    'does not relabel an already %s event after a late rejection',
    async (status) => {
      const event = storedEvent(status);
      const res = await POST(rejectRequest(), { params: Promise.resolve({ id: 'e-1' }) });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        ok: false,
        error: { code: 'already_reviewed', message: 'Already reviewed' },
      });
      expect(event.row.status).toBe(status);
      expect(rpcMock).not.toHaveBeenCalled();
    },
  );

  it('does not reject a pending event in another organization', async () => {
    const event = storedEvent('needs_review', 'other-org');
    const res = await POST(rejectRequest(), { params: Promise.resolve({ id: 'e-1' }) });

    expect(res.status).toBe(409);
    expect(event.row.status).toBe('needs_review');
    expect(event.filters.get('organization_id')).toBe('o-1');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('refuses rejection without the review capability before any write', async () => {
    hasCapabilityMock.mockResolvedValue(false);
    const res = await POST(rejectRequest(), { params: Promise.resolve({ id: 'e-1' }) });

    expect(res.status).toBe(403);
    expect(fromMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

describe('the review notice after a camera-photo decision', () => {
  it('is refreshed once for the session organization after an approval', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });
    const req = new Request('http://test/api/camera-events/e-1/review', {
      method: 'POST',
      body: JSON.stringify({
        detections: [{ inventory_item_id: 'i-1', quantity: 5, confidence: 0.9 }],
      }),
    });
    const res = await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: 'e-1' }),
    });
    expect(res.status).toBe(200);
    expect(scheduleRefreshMock).toHaveBeenCalledExactlyOnceWith('o-1');
  });

  it('is refreshed once for the session organization after a rejection', async () => {
    storedEvent('needs_review');
    const res = await POST(rejectRequest(), { params: Promise.resolve({ id: 'e-1' }) });
    expect(res.status).toBe(200);
    expect(scheduleRefreshMock).toHaveBeenCalledExactlyOnceWith('o-1');
  });

  it('is left alone when the photo was already decided', async () => {
    storedEvent('approved');
    const res = await POST(rejectRequest(), { params: Promise.resolve({ id: 'e-1' }) });
    expect(res.status).toBe(409);
    expect(scheduleRefreshMock).not.toHaveBeenCalled();
  });

  it('is left alone when the body is refused', async () => {
    const req = new Request('http://test/api/camera-events/e-1/review', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const res = await POST(req as unknown as NextRequest, {
      params: Promise.resolve({ id: 'e-1' }),
    });
    expect(res.status).toBe(422);
    expect(scheduleRefreshMock).not.toHaveBeenCalled();
  });
});
