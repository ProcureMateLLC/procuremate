// @vitest-environment node
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const {
  createServiceRoleClientMock,
  checkRateLimitMock,
  sendEmailMock,
  inferenceCountMock,
  lowStockMock,
  refreshReviewMock,
  digestContentMock,
  summaryEmailMock,
} = vi.hoisted(() => ({
  createServiceRoleClientMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  sendEmailMock: vi.fn(),
  inferenceCountMock: vi.fn(),
  lowStockMock: vi.fn(),
  refreshReviewMock: vi.fn(),
  digestContentMock: vi.fn(),
  summaryEmailMock: vi.fn(),
}));

vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: createServiceRoleClientMock }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { webhook: {} },
  checkRateLimit: checkRateLimitMock,
  getClientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/observability/cron', () => ({
  withCronMonitor: (_name: string, fn: () => Promise<Response>) => fn(),
}));
vi.mock('@/lib/url/origin', () => ({ getRequestOrigin: () => 'https://app.example' }));
vi.mock('@/lib/email/resend', () => ({ sendEmail: sendEmailMock }));
vi.mock('@/lib/email/templates', () => ({ dailySummaryEmail: summaryEmailMock }));
vi.mock('@/lib/notifications/digest', () => ({ dailyDigestHasContent: digestContentMock }));
vi.mock('@/lib/review/count', () => ({ loadPendingInferenceCount: inferenceCountMock }));
vi.mock('@/lib/notifications/write', () => ({
  refreshLowStockNotice: lowStockMock,
  refreshReviewQueueNotice: refreshReviewMock,
}));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { GET } from '../route';
import { resetSuppressionCache } from '@/lib/email/suppression';

interface Seed {
  data: unknown[];
  count?: number;
}

// Thenable per-table query stub: every filter method returns the builder, and
// awaiting it resolves to that table's seeded rows. Cast `as never` (like the
// other cron tests) so the loose stub satisfies the typed client signature.
function makeClient(seed: Record<string, Seed>): never {
  const build = (table: string) => {
    const entry = seed[table] ?? { data: [] };
    const result = { data: entry.data, error: null, count: entry.count ?? entry.data.length };
    const builder: Record<string, unknown> = {};
    const chain = () => builder;
    for (const m of ['select', 'in', 'is', 'not', 'or', 'eq', 'gte', 'order', 'limit'])
      builder[m] = chain;
    builder.then = (resolve: (v: typeof result) => void) => resolve(result);
    return builder;
  };
  return { from: (table: string) => build(table) } as never;
}

function makeReq(auth = 'Bearer secret-secret-secret'): NextRequest {
  return new Request('http://test/api/cron/notifications', {
    method: 'GET',
    headers: { authorization: auth },
  }) as unknown as NextRequest;
}

// One admin at org1; `email_suppressions` varies per test. Low stock comes from the
// mocked writer (`lowStockMock`), not from these rows.
function seedWith(suppressed: string[]): Record<string, Seed> {
  return {
    users: {
      data: [
        {
          id: 'user1',
          email: 'Bounced@Example.com',
          organization_id: 'org1',
          organizations: { name: 'Org1', notify_low_stock: true },
        },
      ],
    },
    cameras: { data: [] },
    inference_results: { data: [] },
    inventory_changes: { data: [] },
    camera_events: { data: [] },
    email_suppressions: { data: suppressed.map((email) => ({ email })) },
    notifications: { data: [] },
  };
}

beforeEach(() => {
  // `loadSuppressed` memoizes for 60s, so without this each case inherits the
  // previous one's suppression list instead of its own fixture.
  resetSuppressionCache();
  vi.clearAllMocks();
  process.env.CRON_SECRET = 'secret-secret-secret';
  checkRateLimitMock.mockResolvedValue(null);
  sendEmailMock.mockResolvedValue({ ok: true, id: 'e1' });
  inferenceCountMock.mockReset().mockResolvedValue(0);
  lowStockMock.mockResolvedValue({ shortProducts: 1 });
  refreshReviewMock.mockResolvedValue(undefined);
  digestContentMock.mockReturnValue(false);
  summaryEmailMock.mockReturnValue({ subject: 'Summary', html: '<p>sum</p>' });
});

describe('GET /api/cron/notifications — suppression skip', () => {
  it('isolates a failed inference count without clearing review notices or suppressing other orgs', async () => {
    const seed = seedWith([]);
    seed.users = {
      data: [
        {
          id: 'user1',
          email: 'first@example.com',
          organization_id: 'org1',
          organizations: { name: 'Org1', notify_low_stock: true, notify_daily_summary: true },
        },
        {
          id: 'user2',
          email: 'second@example.com',
          organization_id: 'org2',
          organizations: { name: 'Org2', notify_low_stock: true, notify_daily_summary: true },
        },
      ],
    };
    inferenceCountMock.mockImplementation((_client: unknown, org: string) =>
      org === 'org1' ? Promise.reject(new Error('unavailable')) : Promise.resolve(3),
    );
    digestContentMock.mockReturnValue(true);
    createServiceRoleClientMock.mockReturnValue(makeClient(seed));

    const response = await GET(makeReq());

    expect(response.status).toBe(200);
    expect(sendEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'second@example.com', subject: 'Summary' }),
    );
    expect(sendEmailMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: 'first@example.com', subject: 'Summary' }),
    );
    expect(summaryEmailMock.mock.calls[0]?.[0]).toMatchObject({
      organizationName: 'Org2',
      totals: { pendingReview: 3 },
    });
    // Each org's live low-stock alert is refreshed through its one writer either way.
    expect(lowStockMock.mock.calls.map((call) => call[1]).sort()).toEqual(['org1', 'org2']);
    // The review-queue notice has its own writer (the same one a new camera card
    // uses). A failed count leaves org1's notice alone instead of clearing it.
    expect(refreshReviewMock).toHaveBeenCalledTimes(1);
    expect(refreshReviewMock).toHaveBeenCalledWith(expect.anything(), 'org2', {
      count: 3,
      mode: 'daily',
    });
  });

  it('clears the review-queue notice when the organization turned review notices off', async () => {
    const seed = seedWith([]);
    seed.users = {
      data: [
        {
          id: 'user1',
          email: 'first@example.com',
          organization_id: 'org1',
          organizations: { name: 'Org1', notify_review_queue: false },
        },
      ],
    };
    inferenceCountMock.mockResolvedValue(4);
    createServiceRoleClientMock.mockReturnValue(makeClient(seed));

    const response = await GET(makeReq());

    expect(response.status).toBe(200);
    expect(refreshReviewMock).toHaveBeenCalledWith(expect.anything(), 'org1', {
      count: 0,
      mode: 'daily',
    });
  });

  it('skips a suppressed recipient (case-insensitive) and sends nothing to them', async () => {
    // Suppression stored lowercase; the owner row is mixed-case — the match must hold.
    createServiceRoleClientMock.mockReturnValue(makeClient(seedWith(['bounced@example.com'])));
    const res = await GET(makeReq());
    expect(res.status).toBe(200);
    expect(sendEmailMock).not.toHaveBeenCalled();
    const json = (await res.json()) as { data: { suppressedSkipped: number } };
    expect(json.data.suppressedSkipped).toBe(1);
  });

  it('refreshes the live low-stock alert through its writer, with the run’s clock and origin', async () => {
    createServiceRoleClientMock.mockReturnValue(makeClient(seedWith([])));
    const res = await GET(makeReq());
    expect(res.status).toBe(200);
    expect(lowStockMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'org1', {
      now: expect.any(Date),
      appUrl: 'https://app.example',
    });
    // The writer sends any low-stock email itself; this run sends none of its own.
    expect(sendEmailMock).not.toHaveBeenCalled();
    const json = (await res.json()) as { data: { lowStockRefreshed: number } };
    expect(json.data.lowStockRefreshed).toBe(1);
  });

  it('skips the digest rather than claim nothing is low when the low-stock refresh failed', async () => {
    const seed = seedWith([]);
    seed.users = {
      data: [
        {
          id: 'user1',
          email: 'admin@example.com',
          organization_id: 'org1',
          organizations: { name: 'Org1', notify_daily_summary: true },
        },
      ],
    };
    lowStockMock.mockResolvedValue(null);
    digestContentMock.mockReturnValue(true);
    createServiceRoleClientMock.mockReturnValue(makeClient(seed));

    expect((await GET(makeReq())).status).toBe(200);
    expect(summaryEmailMock).not.toHaveBeenCalled();
  });

  it('tells the digest what the camera did today and what still needs a look', async () => {
    const seed = seedWith([]);
    seed.users = {
      data: [
        {
          id: 'user1',
          email: 'admin@example.com',
          organization_id: 'org1',
          organizations: { name: 'Org1', notify_daily_summary: true },
        },
      ],
    };
    seed.inventory_changes = {
      data: [
        {
          organization_id: 'org1',
          source: 'camera',
          quantity_delta: -1,
          inventory_items: { display_name: 'Listerine' },
        },
        {
          organization_id: 'org1',
          source: 'camera',
          quantity_delta: 1,
          inventory_items: { display_name: 'Listerine' },
        },
        {
          organization_id: 'org1',
          source: 'manual',
          quantity_delta: -2,
          inventory_items: { display_name: 'Soap' },
        },
      ],
    };
    seed.inference_results = { data: [{ organization_id: 'org1' }] };
    inferenceCountMock.mockResolvedValue(2);
    lowStockMock.mockResolvedValue({ shortProducts: 3 });
    digestContentMock.mockReturnValue(true);
    createServiceRoleClientMock.mockReturnValue(makeClient(seed));

    expect((await GET(makeReq())).status).toBe(200);
    expect(summaryEmailMock.mock.calls[0]?.[0]).toMatchObject({
      totals: {
        lowStockCount: 3,
        pendingReview: 2,
        camera: { updatedCounts: 2, addedProducts: 1, needLook: 2 },
      },
    });
  });

  it('leaves camera-outage email to the transition-based helper-health cron', async () => {
    const seed = seedWith([]);
    seed.cameras = {
      data: [
        {
          organization_id: 'org1',
          label: 'Supply room camera',
          last_seen_at: '2026-08-01T12:00:00.000Z',
        },
      ],
    };
    createServiceRoleClientMock.mockReturnValue(makeClient(seed));

    const res = await GET(makeReq());

    expect(res.status).toBe(200);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('leaves retired browser cameras out of the digest’s offline cameras', async () => {
    // Nothing refreshes a legacy webcam's or phone's last-seen time, and the Cameras
    // page calls it Retired, so the digest must not list it as offline either.
    const notCalls: unknown[][] = [];
    const base = makeClient(seedWith([])) as unknown as {
      from: (table: string) => Record<string, unknown>;
    };
    const client = {
      from: (table: string) => {
        const builder = base.from(table);
        if (table === 'cameras') {
          const not = builder.not as (...args: unknown[]) => unknown;
          builder.not = (...args: unknown[]) => {
            notCalls.push(args);
            return not(...args);
          };
        }
        return builder;
      },
    };
    createServiceRoleClientMock.mockReturnValue(client);

    const res = await GET(makeReq());

    expect(res.status).toBe(200);
    expect(notCalls).toContainEqual(['connection_type', 'in', '(webcam,phone)']);
  });
});

it('counts only confirmed network cameras in the offline digest', async () => {
  const seed = seedWith([]);
  seed.users = {
    data: [
      {
        id: 'user1',
        email: 'admin@example.com',
        organization_id: 'org1',
        organizations: { name: 'Org1', notify_daily_summary: true },
      },
    ],
  };
  const camera = {
    organization_id: 'org1',
    connection_type: 'rtsp',
    label: 'Pantry',
    last_seen_at: '2026-08-01T12:00:00Z',
    frame_egress_acknowledged_at: '2026-08-01T00:00:00Z',
    frame_egress_acknowledged_by: 'owner',
  };
  seed.cameras = {
    data: [
      { ...camera, frame_egress_consent_version: null },
      { ...camera, frame_egress_consent_version: CAMERA_CLIP_CONSENT_VERSION },
    ],
  };
  createServiceRoleClientMock.mockReturnValue(makeClient(seed));
  digestContentMock.mockReturnValue(true);
  expect((await GET(makeReq())).status).toBe(200);
  const digest = summaryEmailMock.mock.calls[0]?.[0] as { totals: { offlineCameras: number } };
  expect(digest.totals.offlineCameras).toBe(1);
});
