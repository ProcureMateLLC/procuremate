// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const {
  createServiceRoleClientMock,
  checkRateLimitMock,
  getEnvMock,
  removeMock,
  scanUploadsListMock,
  scanUploadsDeleteMock,
  redactMock,
  loggerErrorMock,
  captureExceptionMock,
} = vi.hoisted(() => ({
  createServiceRoleClientMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  getEnvMock: vi.fn(),
  removeMock: vi.fn(),
  scanUploadsListMock: vi.fn(),
  scanUploadsDeleteMock: vi.fn(),
  redactMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  captureExceptionMock: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({ captureException: captureExceptionMock }));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: createServiceRoleClientMock,
}));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { webhook: {} },
  checkRateLimit: checkRateLimitMock,
  getClientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/observability/cron', () => ({
  withCronMonitor: (_name: string, fn: () => Promise<Response>) => fn(),
}));
vi.mock('@/lib/env', () => ({ getEnv: getEnvMock }));
vi.mock('@/lib/logger', () => ({
  logger: { error: loggerErrorMock, warn: vi.fn(), info: vi.fn() },
}));

import { POST } from '../route';

const SCAN_A = 'org1/u1/scans/a.jpg';
const SCAN_B = 'org1/u1/scans/b.jpg';

// Per-bucket expired object names the list_expired_storage_objects RPC returns.
const expiredByBucket: Record<string, string[]> = {
  'org-uploads': [SCAN_A, SCAN_B],
  snapshots: ['org/org1/cam1/1-x.jpg'],
};

function makeClient() {
  return {
    rpc: (name: string, params: { p_bucket: string }) =>
      name === 'redact_camera_label_text'
        ? (redactMock(params) as Promise<{ data: number; error: { message: string } | null }>)
        : Promise.resolve({ data: expiredByBucket[params.p_bucket] ?? [], error: null }),
    storage: { from: () => ({ remove: removeMock }) },
    from: (table: string) => {
      if (table !== 'scan_uploads') throw new Error(`Unexpected table read: ${table}`);
      return {
        select: () => ({ eq: () => ({ lt: scanUploadsListMock }) }),
        delete: () => ({ eq: () => ({ in: scanUploadsDeleteMock }) }),
      };
    },
  } as never;
}

function makeReq(auth?: string): NextRequest {
  return new Request('http://test/api/cron/prune-archived-images', {
    method: 'POST',
    headers: auth ? { authorization: auth } : {},
  }) as unknown as NextRequest;
}

interface PruneBody {
  data: {
    labelTextRedacted: number;
    perBucket: Record<string, { removed: number; retained: number; window_days: number }>;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  redactMock.mockReset().mockResolvedValue({ data: 0, error: null });
  process.env.CRON_SECRET = 'secret-secret-secret';
  checkRateLimitMock.mockResolvedValue(null);
  getEnvMock.mockReturnValue({
    IMAGE_RETENTION_DAYS: 30,
    CAMERA_LABEL_TEXT_RETENTION_DAYS: 90,
    SNAPSHOT_RETENTION_DAYS: 30,
    SUPABASE_STORAGE_BUCKET: 'snapshots',
  });
  createServiceRoleClientMock.mockReturnValue(makeClient());
  removeMock.mockResolvedValue({ error: null });
  scanUploadsListMock.mockResolvedValue({
    data: [{ storage_key: SCAN_A }, { storage_key: SCAN_B }],
    error: null,
  });
  scanUploadsDeleteMock.mockResolvedValue({ error: null });
});

describe('POST /api/cron/prune-archived-images', () => {
  it('401s without the CRON_SECRET bearer', async () => {
    const res = await POST(makeReq());
    expect(res.status).toBe(401);
    expect(createServiceRoleClientMock).not.toHaveBeenCalled();
  });

  it('removes expired objects from both buckets and reports per-bucket counts', async () => {
    const res = await POST(makeReq('Bearer secret-secret-secret'));
    expect(res.status).toBe(200);
    const json = (await res.json()) as PruneBody;
    expect(json.data.perBucket['org-uploads']).toEqual({
      removed: 2,
      retained: 0,
      window_days: 30,
    });
    expect(json.data.perBucket.snapshots).toEqual({ removed: 1, retained: 0, window_days: 30 });
    // Deleted via the storage API (frees the file), once per bucket here.
    expect(removeMock).toHaveBeenCalledTimes(2);
    // scan_uploads index cleaned for the indexed (org-uploads) bucket only.
    expect(scanUploadsDeleteMock).toHaveBeenCalledTimes(1);
    expect(scanUploadsDeleteMock).toHaveBeenCalledWith('storage_key', [SCAN_A, SCAN_B]);
  });

  it('does not exempt visual-reference photos from the 30-day retention promise', async () => {
    // The mock throws on any item_appearances read. A reference embedding stays
    // useful for its current model after the source still is removed; rollover
    // requires a new operator capture instead of indefinite image retention.
    await POST(makeReq('Bearer secret-secret-secret'));

    expect(removeMock).toHaveBeenCalledWith([SCAN_A, SCAN_B]);
    expect(scanUploadsDeleteMock).toHaveBeenCalledWith('storage_key', [SCAN_A, SCAN_B]);
  });

  it('does not consult fingerprints for the unindexed snapshots bucket', async () => {
    // Camera frames are not enrollment sources and have their own 30-day window;
    // checking them would be a query per batch for no reason.
    const res = await POST(makeReq('Bearer secret-secret-secret'));
    const json = (await res.json()) as PruneBody;

    expect(json.data.perBucket.snapshots).toEqual({ removed: 1, retained: 0, window_days: 30 });
  });
});

describe('reviewed label text retention', () => {
  it('uses the configured cutoff and drains until a short batch', async () => {
    const now = Date.parse('2026-10-19T12:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      redactMock
        .mockResolvedValueOnce({ data: 1000, error: null })
        .mockResolvedValueOnce({ data: 23, error: null });
      const response = await POST(makeReq('Bearer secret-secret-secret'));
      const json = (await response.json()) as PruneBody;
      expect(json.data.labelTextRedacted).toBe(1023);
      expect(redactMock).toHaveBeenCalledTimes(2);
      expect(redactMock).toHaveBeenCalledWith({
        p_before: new Date(now - 90 * 86400000).toISOString(),
        p_limit: 1000,
      });
    } finally {
      clock.mockRestore();
    }
  });
  it('caps a backlog at ten batches per daily run', async () => {
    redactMock.mockResolvedValue({ data: 1000, error: null });
    const json = (await (await POST(makeReq('Bearer secret-secret-secret'))).json()) as PruneBody;
    expect(json.data.labelTextRedacted).toBe(10000);
    expect(redactMock).toHaveBeenCalledTimes(10);
  });
  it.each([false, true])(
    'keeps bucket results when redaction fails (throws %s)',
    async (throws) => {
      captureExceptionMock.mockClear();
      if (throws) redactMock.mockRejectedValueOnce(new Error('database unavailable'));
      else
        redactMock.mockResolvedValueOnce({
          data: null,
          error: { message: 'database unavailable', code: '57014' },
        });
      const response = await POST(makeReq('Bearer secret-secret-secret'));
      const json = (await response.json()) as PruneBody;
      expect(response.status).toBe(200);
      expect(json.data.labelTextRedacted).toBe(0);
      expect(json.data.perBucket.snapshots?.removed).toBe(1);
      expect(redactMock).toHaveBeenCalledTimes(1);
      expect(loggerErrorMock).toHaveBeenCalledWith(
        'prune-archived-images: label text redaction failed',
        { message: 'database unavailable' },
      );
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
      const [reported, context] = captureExceptionMock.mock.calls[0] as [
        Error,
        { tags: Record<string, string> },
      ];
      expect(reported.message).toBe('prune-archived-images: label text redaction failed');
      expect(context.tags).toEqual(
        throws
          ? { cron: 'prune-archived-images' }
          : { cron: 'prune-archived-images', pg_code: '57014' },
      );
    },
  );
  it('opens no issue when redaction succeeds', async () => {
    captureExceptionMock.mockClear();
    await POST(makeReq('Bearer secret-secret-secret'));
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });
});
