// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { UPSTREAM_QUOTA_MESSAGE, UpstreamQuotaError } from '@/lib/api/upstream-quota';

const {
  checkRateLimitMock,
  createServiceRoleClientMock,
  getEnvMock,
  loadFactsMock,
  loadStampsMock,
  loggerWarnMock,
  monitorFailures,
  runOpportunisticSweepMock,
  runVerdictSweepMock,
  withCronMonitorMock,
} = vi.hoisted(() => ({
  checkRateLimitMock: vi.fn(),
  createServiceRoleClientMock: vi.fn(),
  getEnvMock: vi.fn(),
  loadFactsMock: vi.fn(),
  loadStampsMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  monitorFailures: [] as unknown[],
  runOpportunisticSweepMock: vi.fn(),
  runVerdictSweepMock: vi.fn(),
  withCronMonitorMock: vi.fn(
    async (_slug: string, fn: () => Promise<Response>): Promise<Response> => {
      try {
        return await fn();
      } catch (error) {
        monitorFailures.push(error);
        throw error;
      }
    },
  ),
}));

vi.mock('@/lib/ai-credit/gate', () => ({
  // Cron behavior under quota/429 is what these suites assert; the credit gate
  // has its own tests in lib/ai-credit. Always-allow here keeps the sweep's
  // call and log counts about the sweep.
  hasAiCredit: vi.fn().mockResolvedValue(true),
  assertAiCredit: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: createServiceRoleClientMock,
}));
vi.mock('@/lib/env', () => ({ getEnv: getEnvMock }));
vi.mock('@/lib/buy-agent/opportunistic', () => ({
  runOpportunisticSweep: runOpportunisticSweepMock,
  OPPORTUNISTIC_LAST_SWEEP_KEY: 'buy.last_opportunistic_at',
}));
vi.mock('@/lib/buy-agent/research-sweep-orgs-load', () => ({
  loadResearchSweepFacts: loadFactsMock,
  loadSweepStamps: loadStampsMock,
}));
vi.mock('@/lib/buy-agent/verdict-sweep', () => ({ runVerdictSweep: runVerdictSweepMock }));
vi.mock('@/lib/observability/cron', () => ({ withCronMonitor: withCronMonitorMock }));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: loggerWarnMock },
}));

import { POST } from '../route';

const originalCronSecret = process.env.CRON_SECRET;

function makeRequest(): NextRequest {
  return new Request('http://test/api/cron/opportunistic-buy', {
    method: 'POST',
    headers: { authorization: 'Bearer secret' },
  }) as unknown as NextRequest;
}

/** Three workspaces in use and never swept, so the rotation takes them in id order. */
function workspacesInUse() {
  return ['org-1', 'org-2', 'org-3'].map((id) => ({
    id,
    deletedAt: null,
    billingStatus: 'active',
    trialEndsAt: '2026-08-13T00:00:00.000Z',
    hasPaymentMethod: false,
    activeMembers: 1,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  monitorFailures.length = 0;
  process.env.CRON_SECRET = 'secret';
  checkRateLimitMock.mockResolvedValue(null);
  getEnvMock.mockReturnValue({ OPPORTUNISTIC_BUY_ENABLED: 'true' });
  createServiceRoleClientMock.mockReturnValue({});
  loadFactsMock.mockResolvedValue(workspacesInUse());
  loadStampsMock.mockResolvedValue(new Map());
  runOpportunisticSweepMock
    .mockResolvedValueOnce({ ran: true, researched: 1, created: 1 })
    .mockRejectedValueOnce(new UpstreamQuotaError())
    .mockResolvedValueOnce({ ran: true, researched: 1, created: 1 });
  runVerdictSweepMock.mockResolvedValue(undefined);
});

afterEach(() => {
  if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = originalCronSecret;
});

describe('POST /api/cron/opportunistic-buy', () => {
  it('stops remaining orgs and reports one typed service-unavailable failure on quota', async () => {
    const response = await POST(makeRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: UPSTREAM_QUOTA_MESSAGE, code: 'upstream_quota' },
    });
    expect(runOpportunisticSweepMock).toHaveBeenCalledTimes(2);
    expect(runOpportunisticSweepMock).not.toHaveBeenCalledWith(expect.anything(), 'org-3');
    expect(monitorFailures).toHaveLength(1);
    expect(monitorFailures[0]).toBeInstanceOf(UpstreamQuotaError);
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });

  it('keeps the existing warn-and-continue behavior for transient 429 errors', async () => {
    runOpportunisticSweepMock.mockReset();
    runOpportunisticSweepMock
      .mockResolvedValueOnce({ ran: true, researched: 1, created: 1 })
      .mockRejectedValueOnce(new Error('429 rate limit exceeded'))
      .mockResolvedValueOnce({ ran: true, researched: 1, created: 1 });

    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(runOpportunisticSweepMock).toHaveBeenCalledTimes(3);
    expect(loggerWarnMock).toHaveBeenCalledOnce();
    expect(monitorFailures).toHaveLength(0);
  });

  it('rotates workspaces by the stamp the opportunistic sweep writes', async () => {
    runOpportunisticSweepMock.mockReset();
    runOpportunisticSweepMock.mockResolvedValue({ ran: true, researched: 1, created: 1 });

    await POST(makeRequest());

    expect(loadStampsMock).toHaveBeenCalledWith(expect.anything(), 'buy.last_opportunistic_at');
  });
});

describe('POST /api/cron/opportunistic-buy — AI credit gate', () => {
  it('skips an org with no credit instead of sweeping it', async () => {
    // Background research is the largest AI spender. Without this, a cron
    // sweep runs ~15 items per org past an exhausted balance.
    const { hasAiCredit } = await import('@/lib/ai-credit/gate');
    vi.mocked(hasAiCredit).mockResolvedValue(false);
    runOpportunisticSweepMock.mockClear();

    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(runOpportunisticSweepMock).not.toHaveBeenCalled();
    const body = (await response.json()) as { data?: { noCredit?: number; swept?: number } };
    expect(body.data?.swept).toBe(0);
    expect(body.data?.noCredit).toBeGreaterThan(0);

    vi.mocked(hasAiCredit).mockResolvedValue(true);
  });
});
