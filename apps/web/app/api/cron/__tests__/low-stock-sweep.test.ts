// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  sweep: vi.fn(),
  limited: vi.fn(),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { webhook: {} },
  checkRateLimit: mocks.limited,
  getClientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/observability/cron', () => ({
  withCronMonitor: (_slug: string, fn: () => Promise<Response>) => fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ service: true }) }));
vi.mock('@/lib/notifications/low-stock-alert', () => ({
  refreshLowStockForRecentChanges: mocks.sweep,
}));

import { GET } from '../low-stock-sweep/route';

function req(auth?: string): NextRequest {
  return new Request('https://app.test/api/cron/low-stock-sweep', {
    headers: auth ? { authorization: auth } : {},
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = 'secret-secret-secret';
  mocks.limited.mockResolvedValue(null);
  mocks.sweep.mockResolvedValue({ organizations: 2, capped: false });
});

describe('GET /api/cron/low-stock-sweep', () => {
  it('refuses a caller without the cron secret and sweeps nothing', async () => {
    const response = await GET(req());
    expect(response.status).toBe(401);
    expect(mocks.sweep).not.toHaveBeenCalled();
  });

  it('refreshes the organizations whose stock changed, with the run’s clock and origin', async () => {
    const response = await GET(req('Bearer secret-secret-secret'));
    expect(response.status).toBe(200);
    expect(mocks.sweep).toHaveBeenCalledExactlyOnceWith(
      { service: true },
      { now: expect.any(Date), appUrl: expect.stringMatching(/^https?:\/\//) },
    );
    expect(await response.json()).toEqual({ ok: true, data: { organizations: 2, capped: false } });
  });
});
