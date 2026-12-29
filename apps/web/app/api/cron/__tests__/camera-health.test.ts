import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as HealthSignals from '@/lib/cameras/camera-health-signals';
import type { CameraHealthInput } from '@/lib/cameras/camera-health-signals';

const mocks = vi.hoisted(() => {
  // The real rollout policy reads this; each test sets the deployment it needs.
  const env: Record<string, unknown> = {};
  return {
    service: vi.fn(),
    load: vi.fn(),
    assess: vi.fn(),
    rate: vi.fn(),
    monitor: vi.fn(),
    logger: { alert: vi.fn(), warn: vi.fn(), error: vi.fn() },
    env,
  };
});
vi.mock('@/lib/env', () => ({ getEnv: () => mocks.env }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: mocks.service }));
vi.mock('@/lib/cameras/camera-health-signals-load', () => ({ loadCameraHealthInput: mocks.load }));
vi.mock('@/lib/cameras/camera-health-signals', () => ({ assessCameraHealth: mocks.assess }));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.rate,
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/observability/cron', () => ({ withCronMonitor: mocks.monitor }));

import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { GET, POST } from '../camera-health/route';

const CONFIGURED = {
  GEMINI_API_KEY: 'synthetic-gemini-key',
  GEMINI_PRICE_INPUT_MICROS_PER_MTOK: 300_000,
  GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: 2_500_000,
  CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'org-listed',
};
function setDeployment(env: Record<string, unknown>) {
  for (const key of Object.keys(mocks.env)) delete mocks.env[key];
  Object.assign(mocks.env, env);
}

/** Two workspaces whose Helpers reported nothing but not-ready frames for two hours. */
function notReadyInput(at: Date, authorized: (org: string) => boolean): CameraHealthInput {
  const orgs = ['org-listed', 'org-unlisted'];
  const hour = (ago: number) =>
    new Date(Math.floor(at.getTime() / 3_600_000) * 3_600_000 - ago * 3_600_000).toISOString();
  return {
    now: at,
    organizationIds: new Set(orgs),
    cameraHours: orgs.flatMap((org) =>
      [2, 1].map((ago) => ({
        organizationId: org,
        cameraId: `camera-${org}`,
        agentId: `agent-${org}`,
        hour: hour(ago),
        counters: { loss_frames_not_ready: 600 },
      })),
    ),
    agentHours: [],
    lifecycleEvents: [],
    agents: [],
    cameras: orgs.map((org) => ({
      id: `camera-${org}`,
      organizationId: org,
      lastSeenAt: hour(0),
    })),
    billing: { pausedOrgIds: new Set(), unknownOrgIds: new Set() },
    // The loader's own rule: only the workspaces the predicate refuses.
    clipReadingOffOrgIds: new Set(orgs.filter((org) => !authorized(org))),
    geminiDailyTotals: null,
  };
}

const now = new Date('2026-10-19T12:07:00Z');
const tables = [
  'camera_health_hourly',
  'agent_health_hourly',
  'agent_lifecycle_events',
  'camera_clip_reads',
];
const occurredAtTables = new Set(['agent_lifecycle_events', 'camera_clip_reads']);
let requests: { table: string; url: URL; method: string; prefer: string | null }[];
let failTable: string | null;
let throwTable: string | null;
function req(auth = true) {
  return new NextRequest('https://example.test/api/cron/camera-health', {
    headers: auth ? { authorization: 'Bearer test-secret' } : {},
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  setDeployment(CONFIGURED);
  vi.stubEnv('CRON_SECRET', 'test-secret');
  vi.useFakeTimers();
  vi.setSystemTime(now);
  requests = [];
  failTable = null;
  throwTable = null;
  const client = createClient<Database>('https://database.test', 'synthetic-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const table = url.pathname.split('/').at(-1)!;
        requests.push({
          table,
          url,
          method: request.method,
          prefer: request.headers.get('prefer'),
        });
        if (table === throwTable) throw new Error('unavailable');
        if (table === failTable)
          return Promise.resolve(Response.json({ message: 'unavailable' }, { status: 500 }));
        return Promise.resolve(
          new Response(null, { status: 204, headers: { 'content-range': '*/2' } }),
        );
      },
    },
  });
  mocks.service.mockReturnValue(client);
  mocks.rate.mockResolvedValue(null);
  mocks.monitor.mockImplementation((_slug: string, run: () => Promise<Response>) => run());
  mocks.load.mockResolvedValue({ cameras: [{ id: 'camera-1' }, { id: 'camera-2' }] });
  mocks.assess.mockReturnValue([]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('camera-health cron', () => {
  it('keeps paging a listed workspace when the deployment cannot read clips at all', async () => {
    // A lost GEMINI_API_KEY (or a zeroed price) is a fleet-wide outage, not
    // clip reading switched off: it must stay a stop for every listed workspace.
    setDeployment({ CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'org-listed' });
    expect(cameraAgentServerPolicy.hostedInferenceFor('org-listed')).toEqual({
      enabled: false,
      reason: 'not_configured',
    });
    const { assessCameraHealth } = await vi.importActual<typeof HealthSignals>(
      '@/lib/cameras/camera-health-signals',
    );
    mocks.assess.mockImplementation(assessCameraHealth);
    mocks.load.mockImplementation((_sb: unknown, at: Date, authorized: (org: string) => boolean) =>
      Promise.resolve(notReadyInput(at, authorized)),
    );

    const body = (await (await POST(req())).json()) as {
      data: { signals: Record<string, number> };
    };

    expect(body.data.signals).toEqual({ recognition_not_ready: 1, clip_reading_off: 1 });
    expect(mocks.logger.alert).toHaveBeenCalledWith(
      'camera health: recognition not ready [org-listed]',
      expect.objectContaining({ organization_id: 'org-listed' }),
      expect.anything(),
    );
    expect(mocks.logger.alert).not.toHaveBeenCalledWith(
      expect.stringContaining('org-unlisted'),
      expect.anything(),
      expect.anything(),
    );
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'camera health: clip reading off',
      expect.objectContaining({ organization_id: 'org-unlisted' }),
    );
    expect(mocks.logger.warn).not.toHaveBeenCalledWith(
      'camera health: clip reading off',
      expect.objectContaining({ organization_id: 'org-listed' }),
    );
  });

  it('authenticates before reading or pruning, for both HTTP methods', async () => {
    expect(GET).toBe(POST);
    expect((await GET(req(false))).status).toBe(401);
    expect(mocks.service).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('applies the webhook rate limiter before any work', async () => {
    mocks.rate.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await POST(req())).status).toBe(429);
    expect(mocks.monitor).not.toHaveBeenCalled();
  });

  it('reports clear health and prunes every telemetry table at the exact 90-day cutoff', async () => {
    const response = await POST(req());
    expect(await response.json()).toEqual({
      ok: true,
      data: {
        signals: {},
        camerasAssessed: 2,
        pruned: {
          camera_health_hourly: 2,
          agent_health_hourly: 2,
          agent_lifecycle_events: 2,
          camera_clip_reads: 2,
        },
        pruneFailedTables: [],
      },
    });
    expect(mocks.monitor).toHaveBeenCalledWith('camera-health', expect.any(Function));
    expect(mocks.load).toHaveBeenCalledWith(
      mocks.service.mock.results[0]?.value,
      now,
      expect.any(Function),
    );
    // The loader is told which workspaces the facility approved, the allowlist alone.
    const authorized = mocks.load.mock.calls[0]?.[2] as (org: string) => boolean;
    expect(authorized('org-unlisted')).toBe(false);
    expect(authorized('org-listed')).toBe(true);
    expect(requests.map((r) => r.table)).toEqual(tables);
    for (const request of requests) {
      expect(request.method).toBe('DELETE');
      expect(request.prefer).toContain('count=exact');
      expect(
        request.url.searchParams.get(occurredAtTables.has(request.table) ? 'occurred_at' : 'hour'),
      ).toBe('lt.2026-07-21T12:07:00.000Z');
    }
    expect(mocks.logger.alert).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it('pages on stops, logs watches, and exposes only IDs, windows and numbers', async () => {
    mocks.assess.mockReturnValue([
      {
        kind: 'reads_failing',
        severity: 'stop',
        organizationId: 'org-1',
        cameraId: 'camera-1',
        numbers: { failed: 5 },
        privateLabel: 'Do not log',
      },
      {
        kind: 'toward_lens_capped',
        severity: 'watch',
        organizationId: 'org-1',
        agentId: 'agent-1',
        numbers: { capped: 1 },
      },
    ]);
    const response = await POST(req());
    expect(mocks.logger.alert).toHaveBeenCalledOnce();
    expect(mocks.logger.alert).toHaveBeenCalledWith(
      'camera health: reads failing [org-1]',
      {
        organization_id: 'org-1',
        camera_id: 'camera-1',
        observed_at: now.toISOString(),
        window_hours: 24,
        failed: 5,
      },
      { fingerprint: ['camera-health', 'reads_failing', 'org-1'] },
    );
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    expect(mocks.logger.warn).toHaveBeenCalledWith('camera health: toward lens capped', {
      organization_id: 'org-1',
      agent_id: 'agent-1',
      observed_at: now.toISOString(),
      window_hours: 24,
      capped: 1,
    });
    expect(((await response.json()) as { data: { signals: unknown } }).data.signals).toEqual({
      reads_failing: 1,
      toward_lens_capped: 1,
    });
  });

  it('groups stops by kind and organization with a separate stable global spend issue', async () => {
    mocks.assess.mockReturnValue([
      ...['org-1', 'org-2'].map((organizationId) => ({
        kind: 'reads_failing',
        severity: 'stop',
        organizationId,
        numbers: { failed: 10 },
      })),
      {
        kind: 'reads_failing',
        severity: 'stop',
        organizationId: 'org-1',
        cameraId: 'camera-2',
        numbers: { failed: 15 },
      },
      {
        kind: 'runtime_gave_up',
        severity: 'stop',
        organizationId: 'org-1',
        numbers: { starts: 3 },
      },
      { kind: 'gemini_daily_burn', severity: 'stop', numbers: { cost_micros: 300000 } },
    ]);
    await POST(req());
    const fingerprints = [
      { fingerprint: ['camera-health', 'reads_failing', 'org-1'] },
      { fingerprint: ['camera-health', 'reads_failing', 'org-2'] },
      { fingerprint: ['camera-health', 'reads_failing', 'org-1'] },
      { fingerprint: ['camera-health', 'runtime_gave_up', 'org-1'] },
      { fingerprint: ['camera-health', 'gemini_daily_burn'] },
    ];
    expect(mocks.logger.alert.mock.calls.map((call): unknown => call[2])).toEqual(fingerprints);
    vi.setSystemTime(new Date(now.getTime() + 3_600_000));
    await POST(req());
    expect(mocks.logger.alert.mock.calls.slice(5).map((call): unknown => call[2])).toEqual(
      fingerprints,
    );
  });

  it('keeps independently confirmed billing pauses as watch-only logs', async () => {
    const kinds = ['reads_paused_billing', 'recognition_paused_billing'];
    mocks.assess.mockReturnValue(
      kinds.map((kind) => ({
        kind,
        severity: 'watch',
        organizationId: 'org-1',
        numbers: { paused: 10 },
      })),
    );
    await POST(req());
    expect(mocks.logger.alert).not.toHaveBeenCalled();
    expect(mocks.logger.warn.mock.calls.map(([title]): unknown => title)).toEqual(
      kinds.map((kind) => `camera health: ${kind.replaceAll('_', ' ')}`),
    );
  });

  it.each(['response', 'throw'])(
    'contains each prune %s failure and attempts the remaining tables',
    async (failure) => {
      if (failure === 'response') failTable = tables[0]!;
      else throwTable = tables[0]!;
      const response = await POST(req());
      const result = (await response.json()) as {
        data: { pruned: Record<string, number | null>; pruneFailedTables: string[] };
      };
      expect(response.status).toBe(200);
      expect(result.data.pruned).toEqual({
        camera_health_hourly: null,
        agent_health_hourly: 2,
        agent_lifecycle_events: 2,
        camera_clip_reads: 2,
      });
      expect(requests.map((r) => r.table)).toEqual(tables);
      expect(result.data.pruneFailedTables).toEqual(['camera_health_hourly']);
      expect(mocks.logger.alert).toHaveBeenCalledExactlyOnceWith(
        'camera health: telemetry prune failed',
        {
          tables: ['camera_health_hourly'],
          cutoff: '2026-07-21T12:07:00.000Z',
        },
        { fingerprint: ['camera-health', 'telemetry_prune_failed'] },
      );
    },
  );

  it('reports all prune failures together after attempting every table', async () => {
    failTable = tables[0]!;
    throwTable = tables[1]!;
    const result = (await (await POST(req())).json()) as {
      data: { pruneFailedTables: string[] };
    };
    expect(requests.map((r) => r.table)).toEqual(tables);
    expect(result.data.pruneFailedTables).toEqual(tables.slice(0, 2));
    expect(mocks.logger.alert).toHaveBeenCalledExactlyOnceWith(
      'camera health: telemetry prune failed',
      { tables: tables.slice(0, 2), cutoff: '2026-07-21T12:07:00.000Z' },
      { fingerprint: ['camera-health', 'telemetry_prune_failed'] },
    );
  });

  it('preserves a named read failure for the cron monitor without claiming a healthy run', async () => {
    mocks.load.mockRejectedValue(new Error('camera-health: could not read camera_health_hourly'));
    await expect(POST(req())).rejects.toThrow('could not read camera_health_hourly');
    expect(requests).toEqual([]);
    expect(mocks.logger.alert).not.toHaveBeenCalled();
  });
});
