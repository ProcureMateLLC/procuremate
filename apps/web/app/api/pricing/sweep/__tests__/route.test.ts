import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResearchSweepFacts } from '@/lib/buy-agent/research-sweep-orgs-load';

const mocks = vi.hoisted(() => ({
  client: vi.fn(),
  sweep:
    vi.fn<
      (
        sb: unknown,
        orgId: string,
        opts: { deadline: number },
      ) => Promise<{ researched: number; written: number; capped: boolean }>
    >(),
  watched: vi.fn(),
  missingEnv: vi.fn(),
  auth: vi.fn(),
  rateLimit: vi.fn(),
  warn: vi.fn(),
  loadFacts: vi.fn<(sb: unknown) => Promise<ResearchSweepFacts[]>>(),
  loadNewestQuoteAt: vi.fn<(sb: unknown) => Promise<Map<string, number>>>(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: mocks.client }));
vi.mock('@/lib/buy-agent/research-sweep-orgs-load', () => ({
  loadResearchSweepFacts: mocks.loadFacts,
  loadNewestQuoteAt: mocks.loadNewestQuoteAt,
}));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ BILLING_ENFORCEMENT_ENABLED: 'false' }) }));
vi.mock('@/lib/pricing/runner', () => ({
  sweepStalePrices: mocks.sweep,
  refreshWatchedPrices: mocks.watched,
}));
vi.mock('@/lib/buy-agent/research-config', () => ({ missingResearchEnv: mocks.missingEnv }));
vi.mock('@/lib/api/cron-auth', () => ({ requireCronSecret: mocks.auth }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.rateLimit,
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/observability/cron', () => ({
  withCronMonitor: (_name: string, run: () => Promise<Response>) => run(),
}));
vi.mock('@/lib/logger', () => ({ logger: { warn: mocks.warn, error: vi.fn(), info: vi.fn() } }));
import { POST } from '../route';

const WATCHED = { checked: 3, succeeded: 2, failed: 1, switchedOff: 0, capped: false };
const ORGS = ['recent-pro', 'starter-org', 'older-pro', 'oldest-pro'];

function facts(id: string, overrides: Partial<ResearchSweepFacts> = {}): ResearchSweepFacts {
  return {
    id,
    deletedAt: null,
    billingStatus: 'active',
    trialEndsAt: '2026-08-13T00:00:00.000Z',
    hasPaymentMethod: false,
    activeMembers: 1,
    ...overrides,
  };
}

/** Only the in-universe vendor read stays in the route; the workspace reads are mocked above. */
function makeClient(orgs = ORGS) {
  const from = vi.fn((table: string) => {
    if (table !== 'vendors') throw new Error(`unexpected read of ${table}`);
    return {
      select: () => ({
        eq: () =>
          Promise.resolve({
            data: orgs.map((organization_id) => ({ organization_id })),
            error: null,
          }),
      }),
    };
  });
  return { client: { from } };
}
const request = () =>
  new Request('https://app.example/api/pricing/sweep', { method: 'POST' }) as NextRequest;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockReturnValue(null);
  mocks.rateLimit.mockResolvedValue(null);
  mocks.missingEnv.mockReturnValue(null);
  mocks.sweep.mockResolvedValue({ researched: 2, written: 1, capped: false });
  mocks.watched.mockResolvedValue(WATCHED);
  mocks.loadFacts.mockResolvedValue(ORGS.map((id) => facts(id)));
  mocks.loadNewestQuoteAt.mockResolvedValue(
    new Map([
      ['oldest-pro', Date.parse('2026-01-01T00:00:00.000Z')],
      ['older-pro', Date.parse('2026-02-01T00:00:00.000Z')],
      ['recent-pro', Date.parse('2026-09-01T00:00:00.000Z')],
    ]),
  );
});

describe('scheduled pricing sweep', () => {
  it('includes unpriced Starter organizations and rotates oldest prices within the three-org cap', async () => {
    const db = makeClient();
    mocks.client.mockReturnValue(db.client);
    const response = await POST(request());
    expect(response.status).toBe(200);
    const deadline = { deadline: expect.any(Number) as unknown };
    expect(mocks.sweep.mock.calls).toEqual([
      [db.client, 'starter-org', deadline],
      [db.client, 'oldest-pro', deadline],
      [db.client, 'older-pro', deadline],
    ]);
    expect(await response.json()).toMatchObject({
      ok: true,
      data: { watched: WATCHED, totalResearched: 6, totalWritten: 3 },
    });
  });

  it('skips workspaces nobody uses or whose subscription ended, before the three-org cap', async () => {
    mocks.client.mockReturnValue(makeClient([...ORGS, 'deleted-org']).client);
    mocks.loadFacts.mockResolvedValue([
      facts('recent-pro'),
      // Never priced, so it would go first, but nobody uses it.
      facts('starter-org', { activeMembers: 0 }),
      facts('older-pro', { billingStatus: 'canceled' }),
      facts('oldest-pro'),
      facts('deleted-org', { deletedAt: '2026-05-25T00:00:00.000Z' }),
      // No in-universe store, so the weekly sweep has nothing to check for it.
      facts('no-store-org'),
    ]);
    const response = await POST(request());
    expect(mocks.sweep.mock.calls.map((call) => call[1])).toEqual(['oldest-pro', 'recent-pro']);
    expect(await response.json()).toMatchObject({
      ok: true,
      data: { skipped: { deleted: 1, billingLocked: 1, noMembers: 1 } },
    });
  });

  it('answers 500 and researches nothing when the workspaces cannot be read', async () => {
    mocks.client.mockReturnValue(makeClient().client);
    mocks.loadFacts.mockRejectedValue(new Error('db down'));
    expect((await POST(request())).status).toBe(500);
    expect(mocks.sweep).not.toHaveBeenCalled();
  });

  it('checks the stores people chose to watch first, with a hard stop at 120 s', async () => {
    const db = makeClient();
    mocks.client.mockReturnValue(db.client);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await POST(request());
      // A stop that also cuts off a check still running, not just a start deadline.
      expect(timeout).toHaveBeenCalledWith(120_000);
      const [client, opts] = mocks.watched.mock.calls[0]! as [unknown, { signal: AbortSignal }];
      expect(client).toBe(db.client);
      expect(opts.signal).toBe(timeout.mock.results[0]?.value);
    } finally {
      timeout.mockRestore();
    }
    expect(mocks.watched).toHaveBeenCalledOnce();
    expect(mocks.watched.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.sweep.mock.invocationCallOrder[0]!,
    );
  });

  it('ends the watched stage at its stop and still gives the in-universe sweep its time', async () => {
    const db = makeClient();
    mocks.client.mockReturnValue(db.client);
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    // The same stop, fired almost at once, so the test does not wait 120 s.
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(1));
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      // A check that would run past the stop: the stage returns only when cut off.
      mocks.watched.mockImplementation(
        (_sb: unknown, opts: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            opts.signal.addEventListener('abort', () => resolve({ ...WATCHED, capped: true }));
          }),
      );
      await POST(request());
    } finally {
      now.mockRestore();
      timeout.mockRestore();
    }
    expect(mocks.sweep).toHaveBeenCalledTimes(3);
    for (const call of mocks.sweep.mock.calls) {
      expect(call[2]).toEqual({ deadline: 1_000_000 + 180_000 });
    }
  });

  it('keeps the rest of the start budget for the in-universe sweep', async () => {
    const db = makeClient();
    mocks.client.mockReturnValue(db.client);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      await POST(request());
    } finally {
      now.mockRestore();
    }
    // 180 s to START checks: 300 s minus one check's worst case (45 s + a retry).
    // The watched stores' 120 s come out of it; the sweep may start until 180 s.
    for (const call of mocks.sweep.mock.calls) {
      expect(call[2]).toEqual({ deadline: 1_000_000 + 180_000 });
    }
    expect(mocks.sweep).toHaveBeenCalledTimes(3);
  });

  it('still starts the in-universe sweep when watched checks used their whole 120 s', async () => {
    const db = makeClient();
    mocks.client.mockReturnValue(db.client);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      mocks.watched.mockImplementation(() => {
        now.mockReturnValue(1_000_000 + 120_000);
        return Promise.resolve(WATCHED);
      });
      await POST(request());
    } finally {
      now.mockRestore();
    }
    expect(mocks.sweep).toHaveBeenCalledTimes(3);
  });

  it('still checks watched stores, and reports them, when no workspace has an in-universe store', async () => {
    const db = makeClient([]);
    mocks.client.mockReturnValue(db.client);
    const response = await POST(request());
    expect(mocks.watched).toHaveBeenCalledOnce();
    expect(mocks.sweep).not.toHaveBeenCalled();
    expect(mocks.loadFacts).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({
      ok: true,
      data: { watched: WATCHED, totalResearched: 0, totalWritten: 0, orgs: [] },
    });
  });

  it('starts no further workspace once the time budget is spent', async () => {
    const db = makeClient();
    mocks.client.mockReturnValue(db.client);
    const now = vi.spyOn(Date, 'now');
    try {
      // The run is past its whole start budget (a slow read, a long check).
      mocks.watched.mockImplementation(() => {
        now.mockReturnValue(Number.MAX_SAFE_INTEGER);
        return Promise.resolve(WATCHED);
      });
      const response = await POST(request());
      expect(mocks.sweep).not.toHaveBeenCalled();
      expect(await response.json()).toMatchObject({ ok: true, data: { orgs: [] } });
    } finally {
      now.mockRestore();
    }
  });

  it('warns when watched stores were left for next week', async () => {
    mocks.client.mockReturnValue(makeClient().client);
    mocks.watched.mockResolvedValue({ ...WATCHED, capped: true });
    await POST(request());
    expect(mocks.warn).toHaveBeenCalledWith(
      'pricing sweep: watched stores left for next week',
      expect.objectContaining({ checked: 3 }),
    );
  });

  it('does not list organizations or research when provider configuration is missing', async () => {
    mocks.missingEnv.mockReturnValue('TAVILY_API_KEY');
    expect((await POST(request())).status).toBe(503);
    expect(mocks.client).not.toHaveBeenCalled();
    expect(mocks.sweep).not.toHaveBeenCalled();
    expect(mocks.watched).not.toHaveBeenCalled();
  });

  it('requires cron authorization before research', async () => {
    mocks.auth.mockReturnValue(new Response(null, { status: 401 }));
    expect((await POST(request())).status).toBe(401);
    expect(mocks.missingEnv).not.toHaveBeenCalled();
    expect(mocks.sweep).not.toHaveBeenCalled();
    expect(mocks.watched).not.toHaveBeenCalled();
  });
});
