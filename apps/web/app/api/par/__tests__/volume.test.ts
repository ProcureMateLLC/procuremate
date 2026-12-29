import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const sessionMock = vi.fn<() => Promise<unknown>>();
vi.mock('@/lib/auth/session', () => ({ getSession: () => sessionMock() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

let orgRow: { vertical: string | null; vertical_subtype: string | null } | null = {
  vertical: 'nursing_home',
  vertical_subtype: 'Nursing home / LTC',
};
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      from: () => ({
        select: () => ({
          eq: () => ({ maybeSingle: () => Promise.resolve({ data: orgRow, error: null }) }),
        }),
      }),
    }),
}));

const serviceUpdateMock = vi.fn();
const serviceEqMock = vi.fn(() => Promise.resolve({ error: null }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: (table: string) => ({
      update: (patch: Record<string, unknown>) => {
        serviceUpdateMock(table, patch);
        return { eq: serviceEqMock };
      },
    }),
  }),
}));

import { POST } from '../volume/route';

function post(body: unknown) {
  return POST(
    new Request('http://test/api/par/volume', {
      method: 'POST',
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
  );
}

const postVolume = post;
const updateSpy = serviceUpdateMock;

beforeEach(() => {
  sessionMock.mockReset();
  serviceUpdateMock.mockReset();
  serviceEqMock.mockClear();
  sessionMock.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1', role: 'owner' });
  orgRow = { vertical: 'nursing_home', vertical_subtype: 'Nursing home / LTC' };
});

describe('POST /api/par/volume', () => {
  it('requires a session', async () => {
    sessionMock.mockResolvedValue(null);
    const res = await post({ dailyVolume: 120 });
    expect(res.status).toBe(401);
    expect(serviceUpdateMock).not.toHaveBeenCalled();
  });

  it('forbids staff — targets are an admin decision', async () => {
    sessionMock.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1', role: 'staff' });
    const res = await post({ dailyVolume: 120 });
    expect(res.status).toBe(403);
    expect(serviceUpdateMock).not.toHaveBeenCalled();
  });

  it('rejects a non-positive volume before touching anything', async () => {
    const res = await post({ dailyVolume: 0 });
    expect(res.status).toBe(422);
    expect(serviceUpdateMock).not.toHaveBeenCalled();
  });

  it('rejects a missing volume', async () => {
    const res = await post({});
    expect(res.status).toBe(422);
    expect(serviceUpdateMock).not.toHaveBeenCalled();
  });

  it('stores the volume plus the facility type’s unit, scoped to the session org', async () => {
    const res = await post({ dailyVolume: 120 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; data: unknown };
    expect(body.ok).toBe(true);
    expect(body.data).toEqual({ dailyVolume: 120, operationUnit: 'residents' });
    // The service-role write is scoped to the SESSION's org — never a client id.
    expect(serviceUpdateMock).toHaveBeenCalledWith('organizations', {
      daily_volume: 120,
      operation_unit: 'residents',
    });
    expect(serviceEqMock).toHaveBeenCalledWith('id', 'o-1');
  });

  it('falls back to the generic unit when the org has no recognizable type', async () => {
    orgRow = { vertical: 'food_bank', vertical_subtype: null };
    const res = await post({ dailyVolume: 40 });
    expect(res.status).toBe(200);
    expect(serviceUpdateMock).toHaveBeenCalledWith('organizations', {
      daily_volume: 40,
      operation_unit: 'people served per day',
    });
  });

  it('404s when the org row is not visible to the session', async () => {
    orgRow = null;
    const res = await post({ dailyVolume: 40 });
    expect(res.status).toBe(404);
    expect(serviceUpdateMock).not.toHaveBeenCalled();
  });

  it('normalizes a monthly rate and stores the operator phrasing', async () => {
    const res = await postVolume({ value: 1200, noun: 'meals', period: 'month' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.dailyVolume).toBeCloseTo(40, 6);
    expect(body.data.operationUnit).toBe('meals per month');
    expect(updateSpy).toHaveBeenCalledWith(
      'organizations',
      expect.objectContaining({ operation_unit: 'meals per month' }),
    );
  });

  it('still accepts the legacy dailyVolume shape', async () => {
    const res = await postVolume({ dailyVolume: 90 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.dailyVolume).toBe(90);
  });

  it('rejects an unknown period', async () => {
    const res = await postVolume({ value: 10, noun: 'residents', period: 'fortnight' });
    expect(res.status).toBe(422);
  });

  it('rejects a zero value', async () => {
    const res = await postVolume({ value: 0, noun: 'residents', period: 'day' });
    expect(res.status).toBe(422);
  });
});
