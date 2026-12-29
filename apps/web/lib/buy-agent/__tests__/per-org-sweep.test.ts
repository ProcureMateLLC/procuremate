import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ResearchSweepFacts } from '../research-sweep-orgs-load';

const mocks = vi.hoisted(() => ({
  hasAiCredit: vi.fn<(orgId: string, sb: unknown) => Promise<boolean>>(),
  loadFacts: vi.fn<(sb: unknown) => Promise<ResearchSweepFacts[]>>(),
  loadStamps: vi.fn<(sb: unknown, key: string) => Promise<Map<string, number>>>(),
  env: { BILLING_ENFORCEMENT_ENABLED: 'false' },
}));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/ai-credit/gate', () => ({ hasAiCredit: mocks.hasAiCredit }));
vi.mock('@/lib/env', () => ({ getEnv: () => mocks.env }));
vi.mock('../research-sweep-orgs-load', () => ({
  loadResearchSweepFacts: mocks.loadFacts,
  loadSweepStamps: mocks.loadStamps,
}));

import { MAX_ORGS_PER_RUN, runPerOrgAiSweep } from '../per-org-sweep';
import { UpstreamQuotaError } from '@/lib/api/upstream-quota';

type Sweep = (sb: unknown, orgId: string) => Promise<{ ran: boolean; created: number }>;

const sb = { client: 'service-role' } as never;
const NO_SKIPS = { deleted: 0, billingLocked: 0, noMembers: 0 };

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

function run(sweep: Sweep, extra: Partial<Parameters<typeof runPerOrgAiSweep>[1]> = {}) {
  return runPerOrgAiSweep(sb, {
    enabled: true,
    sweep,
    lastSweptKey: 'buy.last_discovery_at',
    subsystem: 's',
    label: 'l',
    ...extra,
  });
}

function sweptIds(sweep: ReturnType<typeof vi.fn<Sweep>>): string[] {
  return sweep.mock.calls.map(([, orgId]) => orgId);
}

async function body(res: Response) {
  return (await res.json()) as { ok: boolean; data: Record<string, unknown> };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.hasAiCredit.mockResolvedValue(true);
  mocks.loadFacts.mockResolvedValue([facts('starter-org')]);
  mocks.loadStamps.mockResolvedValue(new Map());
  mocks.env.BILLING_ENFORCEMENT_ENABLED = 'false';
});

describe('runPerOrgAiSweep', () => {
  it('runs background research for a workspace with a member and AI credit', async () => {
    const sweep = vi.fn<Sweep>().mockResolvedValue({ ran: true, created: 1 });
    const res = await run(sweep);
    expect((await body(res)).data).toEqual({
      enabled: true,
      swept: 1,
      created: 1,
      noCredit: 0,
      deferred: 0,
      skipped: NO_SKIPS,
    });
    expect(mocks.hasAiCredit).toHaveBeenCalledWith('starter-org', sb);
    expect(sweep).toHaveBeenCalledWith(sb, 'starter-org');
  });

  it('short-circuits without reading workspaces when the module is disabled', async () => {
    const sweep = vi.fn<Sweep>();
    const res = await run(sweep, { enabled: false });
    expect((await body(res)).data).toEqual({ enabled: false, swept: 0 });
    expect(mocks.loadFacts).not.toHaveBeenCalled();
    expect(mocks.loadStamps).not.toHaveBeenCalled();
    expect(sweep).not.toHaveBeenCalled();
  });

  it('skips workspaces nobody uses or whose subscription ended, and says how many', async () => {
    mocks.loadFacts.mockResolvedValue([
      facts('in-use'),
      facts('no-members', { activeMembers: 0 }),
      facts('canceled', { billingStatus: 'canceled' }),
      facts('deleted', { deletedAt: '2026-05-25T00:00:00.000Z' }),
    ]);
    const sweep = vi.fn<Sweep>().mockResolvedValue({ ran: true, created: 0 });
    const res = await run(sweep);
    expect(sweptIds(sweep)).toEqual(['in-use']);
    // A skipped workspace costs no credit read either.
    expect(mocks.hasAiCredit).toHaveBeenCalledTimes(1);
    expect((await body(res)).data).toMatchObject({
      swept: 1,
      skipped: { deleted: 1, billingLocked: 1, noMembers: 1 },
    });
  });

  it('applies the app’s billing lock once billing is enforced', async () => {
    mocks.env.BILLING_ENFORCEMENT_ENABLED = 'true';
    mocks.loadFacts.mockResolvedValue([
      facts('paying'),
      facts('expired-trial', {
        billingStatus: 'trialing',
        trialEndsAt: '2020-01-01T00:00:00.000Z',
      }),
    ]);
    const sweep = vi.fn<Sweep>().mockResolvedValue({ ran: true, created: 0 });
    const res = await run(sweep);
    expect(sweptIds(sweep)).toEqual(['paying']);
    expect((await body(res)).data).toMatchObject({ skipped: { billingLocked: 1 } });
  });

  it('researches the least recently swept workspaces first, by the stamp this sweep writes', async () => {
    mocks.loadFacts.mockResolvedValue([facts('recent'), facts('never'), facts('oldest')]);
    mocks.loadStamps.mockResolvedValue(
      new Map([
        ['recent', Date.parse('2026-10-30T04:00:00.000Z')],
        ['oldest', Date.parse('2026-10-01T04:00:00.000Z')],
      ]),
    );
    const sweep = vi.fn<Sweep>().mockResolvedValue({ ran: true, created: 0 });
    await run(sweep, { lastSweptKey: 'buy.last_opportunistic_at' });
    expect(mocks.loadStamps).toHaveBeenCalledWith(sb, 'buy.last_opportunistic_at');
    expect(sweptIds(sweep)).toEqual(['never', 'oldest', 'recent']);
  });

  it(`hands at most ${MAX_ORGS_PER_RUN} workspaces to the sweep and leaves the rest for the next run`, async () => {
    const ids = Array.from(
      { length: MAX_ORGS_PER_RUN + 3 },
      (_, n) => `org-${String(n).padStart(2, '0')}`,
    );
    mocks.loadFacts.mockResolvedValue(ids.map((id) => facts(id)));
    const sweep = vi.fn<Sweep>().mockResolvedValue({ ran: true, created: 0 });
    const res = await run(sweep);
    expect(sweptIds(sweep)).toEqual(ids.slice(0, MAX_ORGS_PER_RUN));
    expect((await body(res)).data).toMatchObject({ swept: MAX_ORGS_PER_RUN, deferred: 3 });
  });

  it('does not spend one of those places on a workspace that is out of AI credit', async () => {
    const ids = Array.from(
      { length: MAX_ORGS_PER_RUN + 1 },
      (_, n) => `org-${String(n).padStart(2, '0')}`,
    );
    mocks.loadFacts.mockResolvedValue(ids.map((id) => facts(id)));
    mocks.hasAiCredit.mockImplementation((orgId) => Promise.resolve(orgId !== 'org-00'));
    const sweep = vi.fn<Sweep>().mockResolvedValue({ ran: true, created: 0 });
    const res = await run(sweep);
    expect(sweptIds(sweep)).toEqual(ids.slice(1));
    expect((await body(res)).data).toMatchObject({
      swept: MAX_ORGS_PER_RUN,
      noCredit: 1,
      deferred: 0,
    });
  });

  it('skips orgs without AI credit and tallies the rest', async () => {
    mocks.loadFacts.mockResolvedValue([facts('rich'), facts('broke'), facts('idle')]);
    mocks.hasAiCredit.mockImplementation((orgId) => Promise.resolve(orgId !== 'broke'));
    const sweep = vi.fn<Sweep>((_sb, orgId) =>
      Promise.resolve({ ran: orgId !== 'idle', created: orgId === 'rich' ? 3 : 0 }),
    );
    const afterCreate = vi.fn(() => Promise.resolve(undefined));
    const res = await run(sweep, { afterCreate });
    expect((await body(res)).data).toEqual({
      enabled: true,
      swept: 1,
      created: 3,
      noCredit: 1,
      deferred: 0,
      skipped: NO_SKIPS,
    });
    expect(sweep).toHaveBeenCalledTimes(2); // 'broke' never reaches the sweep
    // afterCreate only for the org that actually created something.
    expect(afterCreate).toHaveBeenCalledTimes(1);
    expect(afterCreate).toHaveBeenCalledWith(sb, 'rich');
  });

  it('logs and continues past an ordinary per-org failure', async () => {
    mocks.loadFacts.mockResolvedValue([facts('a'), facts('b')]);
    const sweep = vi
      .fn<Sweep>()
      .mockRejectedValueOnce(new Error('tavily hiccup'))
      .mockResolvedValueOnce({ ran: true, created: 1 });
    const res = await run(sweep);
    expect((await body(res)).data).toEqual({
      enabled: true,
      swept: 1,
      created: 1,
      noCredit: 0,
      deferred: 0,
      skipped: NO_SKIPS,
    });
  });

  it('rethrows an upstream-quota error so the route can answer 503', async () => {
    const sweep = vi.fn<Sweep>().mockRejectedValue(new UpstreamQuotaError());
    await expect(run(sweep)).rejects.toBeInstanceOf(UpstreamQuotaError);
  });

  it('returns 500 when the workspaces cannot be read', async () => {
    mocks.loadFacts.mockRejectedValue(new Error('db down'));
    const sweep = vi.fn<Sweep>();
    const res = await run(sweep);
    expect(res.status).toBe(500);
    expect(sweep).not.toHaveBeenCalled();
  });
});
