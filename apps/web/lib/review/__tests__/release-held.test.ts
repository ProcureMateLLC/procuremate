import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  service: vi.fn(),
  refreshNotice: vi.fn(),
  warn: vi.fn(),
  planAccess: vi.fn(),
}));
vi.mock('next/server', () => ({ after: mocks.after }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: mocks.service }));
vi.mock('@/lib/notifications/review-alert', () => ({
  refreshReviewNoticeAfterDecision: mocks.refreshNotice,
}));
vi.mock('@/lib/billing/camera-access', () => ({ loadCameraPlanAccess: mocks.planAccess }));
vi.mock('@/lib/logger', () => ({ logger: { warn: mocks.warn, error: vi.fn(), info: vi.fn() } }));

import { releaseAfterDecision, releaseHeldReadings, scheduleReleaseHeld } from '../release-held';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function client(opts: {
  released?: Record<string, number>;
  failItem?: string;
  reading?: unknown;
  readError?: { code: string };
}) {
  const rpc = vi.fn((_name: string, args: { p_org: string; p_item: string }) =>
    Promise.resolve(
      args.p_item === opts.failItem
        ? { data: null, error: { code: '57014' } }
        : { data: opts.released?.[args.p_item] ?? 0, error: null },
    ),
  );
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: () =>
      Promise.resolve({ data: opts.reading ?? null, error: opts.readError ?? null }),
  };
  const from = vi.fn(() => query);
  return { sb: { rpc, from } as never, rpc, from };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.planAccess.mockResolvedValue({ allowed: true });
});

describe('releaseHeldReadings', () => {
  it('asks once per item and adds up what was applied', async () => {
    const { sb, rpc } = client({ released: { [A]: 2, [B]: 1 } });
    expect(await releaseHeldReadings(sb, 'org', [A, B, A])).toBe(3);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenCalledWith('release_held_camera_readings', { p_org: 'org', p_item: A });
  });

  it('logs a failed item and goes on with the rest', async () => {
    const { sb } = client({ released: { [B]: 1 }, failItem: A });
    expect(await releaseHeldReadings(sb, 'org', [A, B])).toBe(1);
    expect(mocks.warn).toHaveBeenCalledWith('held camera readings not released', {
      organization_id: 'org',
      inventory_item_id: A,
      code: '57014',
    });
  });

  it('releases nothing where the plan no longer covers cameras, as the sweep would', async () => {
    mocks.planAccess.mockResolvedValue({ allowed: false });
    const { sb, rpc } = client({ released: { [A]: 1 } });
    expect(await releaseHeldReadings(sb, 'org', [A])).toBe(0);
    expect(rpc).not.toHaveBeenCalled();
    expect(mocks.planAccess).toHaveBeenCalledWith(sb, 'org');
  });

  it('releases nothing and logs when the plan cannot be checked', async () => {
    mocks.planAccess.mockRejectedValue(new Error('Camera allowance is temporarily unavailable'));
    const { sb, rpc } = client({ released: { [A]: 1 } });
    expect(await releaseHeldReadings(sb, 'org', [A])).toBe(0);
    expect(rpc).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      'held camera readings not released: plan check failed',
      {
        organization_id: 'org',
      },
    );
  });

  it('checks the plan once and skips it entirely when there is nothing to release', async () => {
    const { sb } = client({});
    expect(await releaseHeldReadings(sb, 'org', [])).toBe(0);
    expect(mocks.planAccess).not.toHaveBeenCalled();
    await releaseHeldReadings(sb, 'org', [A, B]);
    expect(mocks.planAccess).toHaveBeenCalledTimes(1);
  });

  it('stops before the next item once the time budget is spent', async () => {
    const { sb, rpc } = client({ released: { [A]: 1 } });
    expect(await releaseHeldReadings(sb, 'org', [A, B], { until: Date.now() - 1 })).toBe(0);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('releaseAfterDecision', () => {
  it('releases every item the answered reading was tied to, then rewrites the notice', async () => {
    const { sb, rpc } = client({
      released: { [A]: 1 },
      reading: {
        summary: { catalog_selection: { status: 'matched', inventory_item_id: A } },
        pending_deltas: null,
        deltas: [],
      },
    });
    expect(await releaseAfterDecision(sb, 'org', 'result-1', [B])).toBe(1);
    expect(rpc.mock.calls.map((call) => call[1].p_item).sort()).toEqual([A, B].sort());
    expect(mocks.refreshNotice).toHaveBeenCalledWith(sb, 'org');
  });

  it('leaves the notice alone when nothing moved', async () => {
    const { sb } = client({ reading: { summary: {}, pending_deltas: [], deltas: [] } });
    expect(await releaseAfterDecision(sb, 'org', 'result-1', [A])).toBe(0);
    expect(mocks.refreshNotice).not.toHaveBeenCalled();
  });

  it('still releases the items it was given when the reading cannot be read', async () => {
    const { sb, rpc } = client({ readError: { code: '57014' }, released: { [A]: 1 } });
    expect(await releaseAfterDecision(sb, 'org', 'result-1', [A])).toBe(1);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe('scheduleReleaseHeld', () => {
  it('runs after the response with the service client', async () => {
    const { sb, rpc } = client({ reading: { summary: {}, deltas: [] }, released: { [A]: 1 } });
    mocks.service.mockReturnValue(sb);
    scheduleReleaseHeld('org', 'result-1', [A]);
    expect(rpc).not.toHaveBeenCalled();
    const task = mocks.after.mock.calls[0]![0] as () => Promise<void>;
    await task();
    expect(rpc).toHaveBeenCalledWith('release_held_camera_readings', { p_org: 'org', p_item: A });
  });

  it('never throws when it cannot be scheduled: the decision is already saved', () => {
    mocks.after.mockImplementation(() => {
      throw new Error('outside a request');
    });
    expect(() => scheduleReleaseHeld('org', 'result-1')).not.toThrow();
    expect(mocks.warn).toHaveBeenCalledWith('held camera release not scheduled', {
      organization_id: 'org',
      error: 'outside a request',
    });
  });
});
