import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCORECARD_ORG_QUERIES } from '@/lib/cameras/camera-scorecard';

const mocks = vi.hoisted(() => ({
  service: vi.fn(),
  getEnv: vi.fn(),
  rate: vi.fn(),
  monitor: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), alert: vi.fn() },
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: mocks.service }));
vi.mock('@/lib/env', () => ({ getEnv: mocks.getEnv }));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.rate,
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/observability/cron', () => ({ withCronMonitor: mocks.monitor }));

import { GET, POST } from '../camera-scorecard/route';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const SHA = 'e2c3051604a4bb36b0236f3e259a1b0ec36369bf';
// Monday 06:30 UTC, as scheduled.
const now = new Date('2026-10-26T06:30:00Z');
const WINDOW = { p_from: '2026-10-19T00:00:00.000Z', p_to: '2026-10-26T00:00:00.000Z' };
/** What the scorecard answers: counts and the queries' own labels. */
const ROWS = [{ state: 'open', wait: '1: under 1 h', cards: 3, note: 'secret label text' }];
const SQL_VERSION = '20261022110000_camera_scorecard_runs';

interface Recorded {
  path: string;
  method: string;
  url: URL;
  body: unknown;
}
let requests: Recorded[];
let respond: (request: Recorded) => Response | undefined;

function req(auth = true) {
  return new NextRequest('https://example.test/api/cron/camera-scorecard', {
    headers: auth ? { authorization: 'Bearer test-secret' } : {},
  });
}
const rpcCalls = () => requests.filter((r) => r.path === '/rest/v1/rpc/camera_scorecard');
const inserts = () =>
  requests.filter((r) => r.path === '/rest/v1/camera_scorecard_runs' && r.method === 'POST');

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('CRON_SECRET', 'test-secret');
  vi.stubEnv('VERCEL_GIT_COMMIT_SHA', SHA);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  requests = [];
  respond = () => undefined;
  const client = createClient<Database>('https://database.test', 'synthetic-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const text = await request.text();
        const recorded = {
          path: url.pathname,
          method: request.method,
          url,
          body: text ? (JSON.parse(text) as unknown) : null,
        };
        requests.push(recorded);
        const custom = respond(recorded);
        if (custom) return custom;
        if (recorded.path.startsWith('/rest/v1/rpc/'))
          return Response.json({ sql_version: SQL_VERSION, rows: ROWS });
        if (recorded.method === 'DELETE')
          return new Response(null, { status: 204, headers: { 'content-range': '*/4' } });
        return new Response(null, { status: 201 });
      },
    },
  });
  mocks.service.mockReturnValue(client);
  mocks.getEnv.mockReturnValue({ CAMERA_SCORECARD_ORG_IDS: undefined });
  mocks.rate.mockResolvedValue(null);
  mocks.monitor.mockImplementation((_slug: string, run: () => Promise<Response>) => run());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('camera-scorecard cron', () => {
  it('authenticates before reading anything, for both HTTP methods', async () => {
    expect(GET).toBe(POST);
    expect((await GET(req(false))).status).toBe(401);
    expect(mocks.service).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it('applies the webhook rate limiter before any work', async () => {
    mocks.rate.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await POST(req())).status).toBe(429);
    expect(mocks.monitor).not.toHaveBeenCalled();
  });

  it('runs only the all-organization S5 totals when no organization is listed', async () => {
    const response = await POST(req());
    expect(await response.json()).toEqual({
      ok: true,
      data: { runs: 1, recorded: 1, alreadyRecorded: 0, failed: 0, pruned: 4 },
    });
    expect(mocks.monitor).toHaveBeenCalledWith('camera-scorecard', expect.any(Function));
    expect(rpcCalls().map((r) => r.body)).toEqual([{ p_query: 'S5', ...WINDOW }]);
    expect(inserts().map((r) => r.body)).toEqual([
      {
        query_id: 'S5',
        organization_id: null,
        window_from: WINDOW.p_from,
        window_to: WINDOW.p_to,
        sql_version: SQL_VERSION,
        repo_commit: SHA,
        rows: ROWS,
      },
    ]);
    expect(mocks.logger.info).toHaveBeenCalledExactlyOnceWith('camera scorecard recorded', {
      query_id: 'S5',
      rows: 1,
    });
    expect(mocks.logger.alert).not.toHaveBeenCalled();
  });

  it('runs S0-S4, S7 and S8 for every listed organization after S5', async () => {
    mocks.getEnv.mockReturnValue({ CAMERA_SCORECARD_ORG_IDS: `${ORG_A}, ${ORG_B}` });
    const body = (await (await POST(req())).json()) as { data: { runs: number; recorded: number } };
    expect(body.data).toMatchObject({ runs: 23, recorded: 23 });
    expect(rpcCalls().map((r) => r.body)).toEqual([
      { p_query: 'S5', ...WINDOW },
      ...[ORG_A, ORG_B].flatMap((p_org) =>
        SCORECARD_ORG_QUERIES.map((p_query) => ({ p_query, p_org, ...WINDOW })),
      ),
    ]);
    expect(inserts()).toHaveLength(23);
    expect(
      inserts().filter(
        (r) => (r.body as { organization_id: string | null }).organization_id === ORG_B,
      ),
    ).toHaveLength(SCORECARD_ORG_QUERIES.length);
  });

  it('logs and alerts with ids, codes and counts, never the rows', async () => {
    mocks.getEnv.mockReturnValue({ CAMERA_SCORECARD_ORG_IDS: ORG_A });
    respond = (r) => {
      const query = (r.body as { p_query?: string } | null)?.p_query;
      return query === 'S3'
        ? Response.json({ code: 'P0001', message: 'secret label text' }, { status: 400 })
        : undefined;
    };
    const response = await POST(req());
    expect(response.status).toBe(200);
    expect(((await response.json()) as { data: unknown }).data).toEqual({
      runs: 12,
      recorded: 11,
      alreadyRecorded: 0,
      failed: 1,
      pruned: 4,
    });
    expect(mocks.logger.alert).toHaveBeenCalledExactlyOnceWith(
      'camera scorecard: runs failed',
      { failed_runs: 1, runs: [{ query_id: 'S3', organization_id: ORG_A, code: 'P0001' }] },
      { fingerprint: ['camera-scorecard', 'runs_failed'] },
    );
    const logged = JSON.stringify(Object.values(mocks.logger).map((fn) => fn.mock.calls));
    expect(logged).not.toContain('secret label text');
  });

  it('records no run when the database refuses the row, and says so', async () => {
    respond = (r) =>
      r.path === '/rest/v1/camera_scorecard_runs' && r.method === 'POST'
        ? Response.json({ code: '23514', message: 'check' }, { status: 400 })
        : undefined;
    await POST(req());
    expect(mocks.logger.info).not.toHaveBeenCalled();
    expect(mocks.logger.alert).toHaveBeenCalledWith(
      'camera scorecard: runs failed',
      { failed_runs: 1, runs: [{ query_id: 'S5', organization_id: null, code: '23514' }] },
      { fingerprint: ['camera-scorecard', 'runs_failed'] },
    );
  });

  it('keeps the first run of a week when the cron is delivered twice or re-run', async () => {
    mocks.getEnv.mockReturnValue({ CAMERA_SCORECARD_ORG_IDS: ORG_A });
    respond = (r) =>
      r.path === '/rest/v1/camera_scorecard_runs' && r.method === 'POST'
        ? Response.json(
            { code: '23505', message: 'duplicate key value violates unique constraint' },
            { status: 409 },
          )
        : undefined;
    const body = (await (await POST(req())).json()) as { data: unknown };
    expect(body.data).toEqual({ runs: 12, recorded: 0, alreadyRecorded: 12, failed: 0, pruned: 4 });
    expect(mocks.logger.alert).not.toHaveBeenCalled();
    expect(mocks.logger.info).toHaveBeenCalledWith('camera scorecard already recorded', {
      query_id: 'S5',
    });
    expect(mocks.logger.info).not.toHaveBeenCalledWith(
      'camera scorecard recorded',
      expect.anything(),
    );
  });

  it('stores nothing from a scorecard that answers in another shape', async () => {
    respond = (r) => (r.path.startsWith('/rest/v1/rpc/') ? Response.json(ROWS) : undefined);
    await POST(req());
    expect(inserts()).toEqual([]);
    expect(mocks.logger.alert).toHaveBeenCalledWith(
      'camera scorecard: runs failed',
      {
        failed_runs: 1,
        runs: [{ query_id: 'S5', organization_id: null, code: 'unexpected_answer' }],
      },
      { fingerprint: ['camera-scorecard', 'runs_failed'] },
    );
  });

  it('prunes runs older than 180 days, and alerts if it cannot', async () => {
    await POST(req());
    const prune = requests.find((r) => r.method === 'DELETE');
    expect(prune?.path).toBe('/rest/v1/camera_scorecard_runs');
    expect(prune?.url.searchParams.get('ran_at')).toBe('lt.2026-04-29T06:30:00.000Z');

    vi.clearAllMocks();
    mocks.monitor.mockImplementation((_slug: string, run: () => Promise<Response>) => run());
    mocks.rate.mockResolvedValue(null);
    respond = (r) =>
      r.method === 'DELETE'
        ? Response.json({ message: 'unavailable' }, { status: 500 })
        : undefined;
    const body = (await (await POST(req())).json()) as { data: { pruned: number | null } };
    expect(body.data.pruned).toBeNull();
    expect(mocks.logger.alert).toHaveBeenCalledExactlyOnceWith(
      'camera scorecard: prune failed',
      { cutoff: '2026-04-29T06:30:00.000Z' },
      { fingerprint: ['camera-scorecard', 'prune_failed'] },
    );
  });

  it('stores no commit it cannot vouch for', async () => {
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', '');
    await POST(req());
    expect((inserts()[0]?.body as { repo_commit: unknown }).repo_commit).toBeNull();
  });
});
