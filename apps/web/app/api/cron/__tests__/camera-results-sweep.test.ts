import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  service: vi.fn(),
  planAccess: vi.fn(),
  pendingCount: vi.fn(),
  notify: vi.fn(),
  alertCard: vi.fn(),
  refreshNotice: vi.fn(),
  rateLimit: vi.fn(),
  monitor: vi.fn(),
  retryRead: vi.fn(),
  logger: { warn: vi.fn(), error: vi.fn(), alert: vi.fn() },
}));

vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: mocks.service }));
vi.mock('@/lib/billing/camera-access', () => ({ loadCameraPlanAccess: mocks.planAccess }));
vi.mock('@/lib/review/count', () => ({ loadPendingInferenceCount: mocks.pendingCount }));
vi.mock('@/lib/push/dispatch', () => ({ notifyOrgNeedsReview: mocks.notify }));
vi.mock('@/lib/notifications/review-alert', () => ({
  alertNewReviewCard: mocks.alertCard,
  refreshReviewNoticeAfterDecision: mocks.refreshNotice,
}));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.rateLimit,
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/observability/cron', () => ({ withCronMonitor: mocks.monitor }));
vi.mock('@/lib/supabase/transient-retry', () => ({ withTransientRetry: mocks.retryRead }));

import { GET, POST } from '../camera-results-sweep/route';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const MINUTE = 60_000;
interface StoredResult {
  id: string;
  organization_id: string;
  created_at: string;
  status: string;
  summary: null;
}
interface RequestRecord {
  method: string;
  url: URL;
}
let rows: StoredResult[];
let organizations: { id: string; deleted_at: string | null }[];
let requests: RequestRecord[];
let gatedIds: string[];
let gateOutcomes: Record<string, 'needs_review' | 'approved' | 'failure'>;
let afterGate: (() => void) | undefined;
let readFailure: string | undefined;
let client: ReturnType<typeof createClient<Database>>;
let switchedOnOrgs: string[];
let heldRows: { organization_id: string; summary: unknown; pending_deltas: unknown }[];
let releases: { p_org: string; p_item: string }[];
let releaseAnswer: Record<string, number>;

function row(id: string, ageMinutes: number, organizationId = 'org-1'): StoredResult {
  return {
    id,
    organization_id: organizationId,
    created_at: new Date(NOW - ageMinutes * MINUTE).toISOString(),
    status: 'pending',
    summary: null,
  };
}

/** Exercise real PostgREST query construction without any network or database. */
async function databaseFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  requests.push({ method: request.method, url });
  if (url.pathname.endsWith('/rpc/apply_inference_result')) {
    const { p_result: id } = (await request.json()) as { p_result: string };
    gatedIds.push(id);
    const outcome = gateOutcomes[id] ?? 'needs_review';
    afterGate?.();
    if (outcome === 'failure') {
      return Response.json({ code: 'XX000', message: 'gate unavailable' }, { status: 500 });
    }
    const stored = rows.find((candidate) => candidate.id === id);
    if (stored) stored.status = outcome;
    return Response.json(null);
  }
  if (url.pathname.endsWith('/rpc/release_held_camera_readings')) {
    const body = (await request.json()) as { p_org: string; p_item: string };
    releases.push(body);
    return Response.json(releaseAnswer[body.p_item] ?? 0);
  }
  if (request.method !== 'GET') throw new Error(`Unexpected mutation: ${request.method}`);
  if (url.pathname.endsWith('/org_settings')) {
    return Response.json(switchedOnOrgs.map((organization_id) => ({ organization_id })));
  }
  if (
    url.pathname.endsWith('/inference_results') &&
    url.searchParams.get('select') === 'organization_id,summary,pending_deltas'
  ) {
    return Response.json(heldRows);
  }
  if (url.pathname.endsWith('/organizations')) {
    if (readFailure === 'organizations') {
      return Response.json({ message: 'organizations unavailable' }, { status: 500 });
    }
    return Response.json(organizations);
  }
  if (!url.pathname.endsWith('/inference_results')) throw new Error('Unexpected table');
  if (url.searchParams.get('select') === 'status,summary') {
    const id = url.searchParams.get('id')?.slice(3);
    const found = rows.find((candidate) => candidate.id === id);
    return Response.json(found ? [{ status: found.status, summary: found.summary }] : []);
  }
  if (readFailure === 'candidates') {
    return Response.json({ message: 'pending results unavailable' }, { status: 500 });
  }
  const bounds = url.searchParams.getAll('created_at');
  let selected = rows.filter(
    (candidate) =>
      candidate.status === 'pending' &&
      bounds.every((bound) => {
        const separator = bound.indexOf('.');
        const operator = bound.slice(0, separator);
        const timestamp = Date.parse(bound.slice(separator + 1));
        return operator === 'gt'
          ? Date.parse(candidate.created_at) > timestamp
          : Date.parse(candidate.created_at) <= timestamp;
      }),
  );
  if (url.searchParams.has('order')) {
    const direction = url.searchParams.get('order')?.startsWith('created_at.desc') ? -1 : 1;
    selected = selected.sort(
      (left, right) => direction * left.created_at.localeCompare(right.created_at),
    );
  }
  return Response.json(selected.slice(0, Number(url.searchParams.get('limit'))));
}

function req(authorized = true): NextRequest {
  return new NextRequest('https://app.test/api/cron/camera-results-sweep', {
    headers: authorized ? { authorization: 'Bearer test-cron-secret' } : {},
  });
}

async function result(response: Response) {
  return (await response.json()) as {
    ok: boolean;
    data: {
      regated: number;
      needsReview: number;
      approved: number;
      failed: number;
      skippedOrgs: number;
      overdue: number;
    };
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubEnv('CRON_SECRET', 'test-cron-secret');
  rows = [];
  organizations = [{ id: 'org-1', deleted_at: null }];
  requests = [];
  gatedIds = [];
  gateOutcomes = {};
  afterGate = undefined;
  readFailure = undefined;
  switchedOnOrgs = [];
  heldRows = [];
  releases = [];
  releaseAnswer = {};
  client = createClient<Database>('https://database.test', 'synthetic-test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: databaseFetch },
  });
  mocks.service.mockReturnValue(client);
  mocks.planAccess.mockResolvedValue({ allowed: true });
  mocks.pendingCount.mockResolvedValue(3);
  mocks.notify.mockResolvedValue(undefined);
  mocks.alertCard.mockResolvedValue(undefined);
  mocks.rateLimit.mockResolvedValue(null);
  mocks.monitor.mockImplementation((_slug: string, task: () => Promise<unknown>) => task());
  mocks.retryRead.mockImplementation((read: () => PromiseLike<unknown>) => read());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('camera-results-sweep cron', () => {
  it('checks the rate limit before refusing a missing cron secret', async () => {
    expect((await POST(req(false))).status).toBe(401);
    expect(mocks.rateLimit).toHaveBeenCalledWith({}, 'cron-camera-results-sweep:127.0.0.1');
    expect(mocks.monitor).not.toHaveBeenCalled();
    expect(mocks.service).not.toHaveBeenCalled();
  });

  it('returns rate limiting before authentication or database work', async () => {
    mocks.rateLimit.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await POST(req(false))).status).toBe(429);
    expect(mocks.service).not.toHaveBeenCalled();
  });

  it('exposes GET and returns zero counts for an empty sweep', async () => {
    expect(GET).toBe(POST);
    const response = await GET(req());
    expect((await result(response)).data).toEqual({
      regated: 0,
      needsReview: 0,
      approved: 0,
      failed: 0,
      released: 0,
      skippedOrgs: 0,
      overdue: 0,
    });
    expect(mocks.monitor).toHaveBeenCalledWith('camera-results-sweep', expect.any(Function));
    expect(mocks.planAccess).not.toHaveBeenCalled();
  });

  it('bounds all three pending reads and retries the explicit database reads', async () => {
    rows = [row('recent', 20)];
    await POST(req());
    const reads = requests.filter(
      ({ url }) =>
        url.pathname.endsWith('/inference_results') &&
        url.searchParams.get('select') === 'id,organization_id,created_at',
    );
    expect(reads).toHaveLength(3);
    for (const { url } of reads) expect(url.searchParams.get('status')).toBe('eq.pending');
    const oldest = reads.find(({ url }) => url.searchParams.get('order') === 'created_at.asc')?.url;
    const newest = reads.find(
      ({ url }) => url.searchParams.get('order') === 'created_at.desc',
    )?.url;
    expect(oldest?.searchParams.get('limit')).toBe('200');
    expect(newest?.searchParams.get('limit')).toBe('50');
    const recentBounds = ['gt.2026-10-17T12:00:00.000Z', 'lte.2026-10-18T11:50:00.000Z'];
    expect(oldest?.searchParams.getAll('created_at')).toEqual(recentBounds);
    expect(newest?.searchParams.getAll('created_at')).toEqual(recentBounds);
    const crossing = reads.find(({ url }) => url.searchParams.get('limit') === '100')?.url;
    expect(crossing?.searchParams.getAll('created_at')).toEqual([
      'gt.2026-10-17T11:40:00.000Z',
      'lte.2026-10-17T12:00:00.000Z',
    ]);
    const orgRead = requests.find(({ url }) => url.pathname.endsWith('/organizations'))?.url;
    expect(orgRead?.searchParams.get('select')).toBe('id,deleted_at');
    expect(orgRead?.searchParams.get('id')).toBe('in.(org-1)');
    expect(mocks.retryRead).toHaveBeenCalledTimes(4);
    for (const call of mocks.retryRead.mock.calls)
      expect(call[1]).toEqual({ delaysMs: [250, 1000, 2500] });
  });

  it('gates only the planned recent ids, once each, and never directly mutates result rows', async () => {
    rows = [
      row('too-new', 9),
      row('oldest', 1439),
      row('newer', 10),
      row('overdue', 1440),
      row('ancient', 1500),
    ];
    await POST(req());
    expect(gatedIds).toEqual(['oldest', 'newer']);
    expect(
      requests
        .filter(({ url }) => url.pathname.endsWith('/inference_results'))
        .every(({ method }) => method === 'GET'),
    ).toBe(true);
    expect(
      requests
        .filter(({ method }) => method !== 'GET')
        .every(({ url }) => url.pathname.endsWith('/rpc/apply_inference_result')),
    ).toBe(true);
  });

  it('checks access once per live org and excludes denied, deleted, missing and failed-plan orgs', async () => {
    rows = [
      row('allowed-1', 30),
      row('allowed-2', 20),
      row('denied', 20, 'denied'),
      row('deleted', 20, 'deleted'),
      row('missing', 20, 'missing'),
      row('plan-error', 20, 'plan-error'),
      row('denied-overdue', 1441, 'denied'),
    ];
    organizations.push(
      { id: 'denied', deleted_at: null },
      { id: 'deleted', deleted_at: '2026-10-01T00:00:00Z' },
      { id: 'plan-error', deleted_at: null },
    );
    mocks.planAccess.mockImplementation((_sb: unknown, org: string) =>
      org === 'plan-error'
        ? Promise.reject(new Error('private details'))
        : Promise.resolve({ allowed: org !== 'denied' }),
    );
    const response = await POST(req());
    expect(gatedIds).toEqual(['allowed-1', 'allowed-2']);
    expect(mocks.planAccess).toHaveBeenCalledTimes(3);
    expect((await result(response)).data).toMatchObject({ skippedOrgs: 4, overdue: 0 });
    expect(mocks.logger.warn).toHaveBeenCalledWith('camera results sweep: plan check failed', {
      organization_id: 'plan-error',
    });
    expect(mocks.logger.alert).not.toHaveBeenCalled();
  });

  it('announces three new review cards with one count and push for the org', async () => {
    rows = [row('r1', 30), row('r2', 20), row('r3', 10)];
    const response = await POST(req());
    expect((await result(response)).data).toMatchObject({
      regated: 3,
      needsReview: 3,
      approved: 0,
      failed: 0,
    });
    expect(mocks.pendingCount).toHaveBeenCalledTimes(1);
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith('org-1', 3);
    expect(mocks.alertCard).toHaveBeenCalledTimes(3);
    for (const id of ['r1', 'r2', 'r3']) {
      expect(mocks.alertCard).toHaveBeenCalledWith(client, {
        organizationId: 'org-1',
        resultId: id,
        cardCount: 3,
      });
    }
  });

  it('announces each org independently and waits for every scheduled alert', async () => {
    rows = [row('r1', 30), row('r2', 20, 'org-2')];
    organizations.push({ id: 'org-2', deleted_at: null });
    let release: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: (() => void) | undefined;
    const scheduled = new Promise<void>((resolve) => {
      started = resolve;
    });
    mocks.alertCard.mockImplementationOnce(() => {
      started?.();
      return waiting;
    });
    mocks.alertCard.mockRejectedValueOnce(new Error('alert failed'));
    let finished = false;
    const response = POST(req()).then((value) => {
      finished = true;
      return value;
    });
    await scheduled;
    expect(finished).toBe(false);
    release?.();
    expect((await response).status).toBe(200);
    expect(mocks.notify).toHaveBeenCalledTimes(2);
    expect(mocks.alertCard).toHaveBeenCalledTimes(2);
  });

  it('counts approved rows without announcing review cards', async () => {
    rows = [row('approved', 20)];
    gateOutcomes.approved = 'approved';
    const response = await POST(req());
    expect((await result(response)).data).toMatchObject({
      regated: 1,
      approved: 1,
      needsReview: 0,
    });
    expect(mocks.pendingCount).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.alertCard).not.toHaveBeenCalled();
  });

  it('counts a gate error and continues with other rows', async () => {
    rows = [row('failed', 30), row('success', 20)];
    gateOutcomes.failed = 'failure';
    const response = await POST(req());
    expect(gatedIds).toEqual(['failed', 'success']);
    expect((await result(response)).data).toMatchObject({ regated: 1, failed: 1, needsReview: 1 });
    expect(mocks.logger.warn).toHaveBeenCalledWith('camera results sweep: gate failed', {
      result_id: 'failed',
      organization_id: 'org-1',
      code: 'XX000',
    });
  });

  it('continues after an unexpected thrown gate failure without logging its message', async () => {
    rows = [row('failed', 30), row('success', 20)];
    vi.spyOn(client, 'rpc').mockImplementationOnce(() => {
      throw new Error('private transport details');
    });
    const response = await POST(req());
    expect(gatedIds).toEqual(['success']);
    expect((await result(response)).data).toMatchObject({ regated: 1, failed: 1, needsReview: 1 });
    expect(mocks.logger.warn).toHaveBeenCalledWith('camera results sweep: gate failed', {
      result_id: 'failed',
      organization_id: 'org-1',
      code: 'unexpected_error',
    });
  });

  it('raises one overdue issue with capped ids and unique organizations, without gating those rows', async () => {
    rows = Array.from({ length: 25 }, (_, index) =>
      row(`overdue-${index}`, 1441, index % 2 ? 'org-2' : 'org-1'),
    );
    organizations.push({ id: 'org-2', deleted_at: null });
    const response = await POST(req());
    expect((await result(response)).data).toMatchObject({ regated: 0, overdue: 25 });
    expect(gatedIds).toEqual([]);
    expect(mocks.logger.alert).toHaveBeenCalledExactlyOnceWith(
      'camera result stuck in pending past 24h',
      {
        count: 25,
        result_ids: rows.slice(0, 20).map(({ id }) => id),
        organization_ids: ['org-1', 'org-2'],
      },
    );
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('does not gate a selected row that crosses 24 hours while the preceding row runs', async () => {
    rows = [row('first', 1439.99), row('crosses-cutoff', 1439.98), row('recent', 20)];
    afterGate = () => {
      vi.setSystemTime(NOW + 2_000);
    };
    const response = await POST(req());
    expect(gatedIds).toEqual(['first', 'recent']);
    expect((await result(response)).data).toMatchObject({ regated: 2, failed: 0 });
  });

  it('stops starting gates at the 45-second budget and still announces completed cards', async () => {
    rows = [row('first', 30), row('not-started', 20)];
    afterGate = () => {
      vi.setSystemTime(NOW + 45_000);
    };
    const response = await POST(req());
    expect(gatedIds).toEqual(['first']);
    expect((await result(response)).data).toMatchObject({ regated: 1, needsReview: 1 });
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.alertCard).toHaveBeenCalledTimes(1);
  });

  it('releases readings held behind an answered one, per item, only where automatic writes are on (PM-497 A2)', async () => {
    const item = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';
    switchedOnOrgs = ['org-1', 'org-2'];
    heldRows = [
      {
        organization_id: 'org-1',
        summary: { catalog_selection: { status: 'matched', inventory_item_id: item } },
        pending_deltas: [],
      },
      {
        organization_id: 'org-1',
        summary: { catalog_selection: { status: 'matched', inventory_item_id: item } },
        pending_deltas: [],
      },
      {
        organization_id: 'org-2',
        summary: {},
        pending_deltas: [{ suggested_inventory_item_id: other }],
      },
    ];
    releaseAnswer = { [item]: 2 };
    mocks.planAccess.mockImplementation((_sb: unknown, organizationId: string) =>
      Promise.resolve({ allowed: organizationId === 'org-1' }),
    );

    const response = await POST(req());

    expect((await result(response)).data).toMatchObject({ released: 2 });
    expect(releases).toEqual([{ p_org: 'org-1', p_item: item }]);
    expect(mocks.refreshNotice).toHaveBeenCalledTimes(1);
    expect(mocks.refreshNotice).toHaveBeenCalledWith(client, 'org-1');
    const held = requests.find(
      (r) => r.url.searchParams.get('select') === 'organization_id,summary,pending_deltas',
    );
    expect(held?.url.searchParams.get('status')).toBe('eq.needs_review');
    expect(held?.url.searchParams.get('summary->>review_reason')).toBe(
      'in.(earlier_movement_unresolved)',
    );
  });

  it('releases nothing when no workspace has automatic writes on', async () => {
    heldRows = [{ organization_id: 'org-1', summary: {}, pending_deltas: [] }];
    const response = await POST(req());
    expect((await result(response)).data).toMatchObject({ released: 0 });
    expect(releases).toEqual([]);
    expect(
      requests.some(
        (r) => r.url.searchParams.get('select') === 'organization_id,summary,pending_deltas',
      ),
    ).toBe(false);
  });

  it.each(['candidates', 'organizations'])(
    'names failed %s reads and gates nothing',
    async (failure) => {
      rows = [row('recent', 20)];
      readFailure = failure;
      await expect(POST(req())).rejects.toThrow(/^camera-results-sweep: could not read /);
      expect(gatedIds).toEqual([]);
    },
  );
});
