import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  client: vi.fn(),
  credit: vi.fn(),
  seed: vi.fn(),
  auth: vi.fn(),
  rateLimit: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: mocks.client }));
vi.mock('@/lib/ai-credit/gate', () => ({ hasAiCredit: mocks.credit }));
vi.mock('@/lib/vendor-universe/seed', () => ({ runVendorDiscoveryAndSeed: mocks.seed }));
vi.mock('@/lib/api/cron-auth', () => ({ requireCronSecret: mocks.auth }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.rateLimit,
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/observability/cron', () => ({
  withCronMonitor: (_name: string, run: () => Promise<Response>) => run(),
}));
import { POST } from '@/app/api/cron/vendor-universe-refresh/route';

function makeClient() {
  const configs = [
    {
      organization_id: 'starter-org',
      locations: ['Boston'],
      what_they_buy: ['Food'],
      org_type: 'nonprofit',
      tax_status: null,
    },
  ];
  const updatedOrg = vi.fn().mockResolvedValue({ error: null });
  const update = vi.fn(() => ({ eq: updatedOrg }));
  const limit = vi.fn().mockResolvedValue({ data: configs, error: null });
  const or = vi.fn(() => ({ limit }));
  const is = vi.fn(() => ({ or }));
  const selectConfigs = vi.fn(() => ({ is }));
  const from = vi.fn((table: string) => {
    if (table === 'vendor_universe_config') return { select: selectConfigs, update };
    if (table === 'organizations')
      return {
        select: () => ({
          in: () => Promise.resolve({ data: [{ id: 'starter-org', vertical: 'food_bank' }] }),
        }),
      };
    return { update };
  });
  return { client: { from }, is, or, limit, update, updatedOrg };
}
const request = () =>
  new Request('https://app.example/api/cron/vendor-universe-refresh', {
    method: 'POST',
  }) as NextRequest;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockReturnValue(null);
  mocks.rateLimit.mockResolvedValue(null);
  mocks.credit.mockResolvedValue(true);
  mocks.seed.mockResolvedValue({ inserted: 1, skipped: 0 });
});

describe('vendor refresh cron', () => {
  it('refreshes a Starter organization and retains the deleted-org, cooldown and batch limits', async () => {
    const db = makeClient();
    mocks.client.mockReturnValue(db.client);
    const result = await POST(request());
    expect(await result.json()).toEqual({
      ok: true,
      data: { refreshed: 1, skipped: 0, noCredit: 0 },
    });
    expect(db.is).toHaveBeenCalledWith('organizations.deleted_at', null);
    expect(db.or).toHaveBeenCalledWith(
      expect.stringMatching(/^last_discovered_at.is.null,last_discovered_at.lt\./),
    );
    expect(db.limit).toHaveBeenCalledWith(20);
    expect(mocks.credit).toHaveBeenCalledWith('starter-org', db.client);
    expect(mocks.seed).toHaveBeenCalledWith(
      db.client,
      expect.objectContaining({ organization_id: 'starter-org', what_they_buy: ['Food'] }),
      'food_bank',
    );
    expect(db.updatedOrg).toHaveBeenCalledWith('organization_id', 'starter-org');
  });

  it('does not research or mark refreshed when AI credit is exhausted', async () => {
    const db = makeClient();
    mocks.client.mockReturnValue(db.client);
    mocks.credit.mockResolvedValue(false);
    const result = await POST(request());
    expect(await result.json()).toEqual({
      ok: true,
      data: { refreshed: 0, skipped: 0, noCredit: 1 },
    });
    expect(mocks.seed).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('keeps failed discoveries eligible for a later retry', async () => {
    const db = makeClient();
    mocks.client.mockReturnValue(db.client);
    mocks.seed.mockRejectedValueOnce(new Error('provider unavailable'));
    const result = await POST(request());
    expect(await result.json()).toEqual({
      ok: true,
      data: { refreshed: 0, skipped: 1, noCredit: 0 },
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('requires cron authorization before creating a service client', async () => {
    mocks.auth.mockReturnValue(new Response(null, { status: 401 }));
    expect((await POST(request())).status).toBe(401);
    expect(mocks.client).not.toHaveBeenCalled();
  });
});
