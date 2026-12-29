import { createClient } from '@supabase/supabase-js';
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../heartbeat/route';

const { authenticateAgent, createServiceRoleClient, warn } = vi.hoisted(() => ({
  authenticateAgent: vi.fn(),
  createServiceRoleClient: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@/lib/agent/auth', () => ({ authenticateAgent }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn().mockResolvedValue(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn, info: vi.fn(), alert: vi.fn() },
}));

const agentId = '11111111-1111-4111-a111-111111111111';
const organizationId = '22222222-2222-4222-a222-222222222222';
const activeId = '33333333-3333-4333-a333-333333333333';
const failedId = '44444444-4444-4444-a444-444444444444';
interface Write {
  url: URL;
  values: Record<string, unknown>;
}
let writes: Write[];
let upserts: Write[];
let failCaptureWrite: boolean;
let failHealthWrite: boolean;
let pauseRows: { id: string; paused_at: string | null; agent_ref?: string }[];
let pauseReads: URL[];
let failPauseWrite: boolean;
let failPauseRead: boolean;

function request(body: Record<string, unknown>): NextRequest {
  return new Request('https://app.example/api/agent/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  writes = [];
  upserts = [];
  failCaptureWrite = false;
  failHealthWrite = false;
  pauseRows = [];
  pauseReads = [];
  failPauseWrite = false;
  failPauseRead = false;
  warn.mockReset();
  authenticateAgent.mockResolvedValue({ agentId, organizationId });
  // Exercise the real PostgREST builder. Only its network boundary is replaced;
  // these assertions inspect the actual filters sent to the database.
  const client = createClient('https://pm602.invalid', 'synthetic-test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const outgoing = new Request(input, init);
        const url = new URL(outgoing.url);
        if (outgoing.method === 'PATCH') {
          const values = JSON.parse(await outgoing.text()) as Record<string, unknown>;
          writes.push({ url, values });
          if (failPauseWrite && 'pause_confirmed_at' in values) {
            return new Response(
              JSON.stringify({ code: '42703', message: 'synthetic missing column' }),
              {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
          if (failCaptureWrite && 'last_capture_failure_at' in values) {
            return new Response(JSON.stringify({ message: 'synthetic database failure' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith('/rpc/record_agent_health')) {
          return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
        }
        if (outgoing.method === 'POST') {
          upserts.push({
            url,
            values: JSON.parse(await outgoing.text()) as Record<string, unknown>,
          });
          return failHealthWrite
            ? new Response(JSON.stringify({ message: 'relation does not exist' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
              })
            : new Response(null, { status: 201 });
        }
        if (outgoing.method === 'GET' && url.searchParams.get('select') === 'id,paused_at') {
          pauseReads.push(url);
          if (failPauseRead)
            return new Response(
              JSON.stringify({ code: '42703', message: 'synthetic missing column' }),
              {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          // Simulate the database's owner filter; inspect it again in assertions.
          const rows = pauseRows.filter(
            (row) => !row.agent_ref || url.searchParams.get('agent_ref') === 'eq.' + row.agent_ref,
          );
          return new Response(JSON.stringify(rows), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        // The optional configured-camera list checks revoked identities.
        return new Response('[]', { headers: { 'Content-Type': 'application/json' } });
      },
    },
  });
  createServiceRoleClient.mockReturnValue(client);
});

describe('camera capture health heartbeat', () => {
  it('requires matching resume proof on claims, live frames and failures in the same write', async () => {
    const marker = '2026-10-07T18:01:02.123456+00:00';
    const response = await POST(
      request({
        active_camera_ids: [activeId],
        failed_camera_ids: [failedId],
        camera_resume_markers: { [activeId]: marker, [failedId]: marker },
      }),
    );
    expect(response.status).toBe(200);
    const cameraWrites = writes.filter((write) => write.url.pathname.endsWith('/cameras'));
    expect(cameraWrites).toHaveLength(3);
    for (const write of cameraWrites) {
      const cameraId = 'last_capture_failure_at' in write.values ? failedId : activeId;
      expect(write.url.searchParams.get('organization_id')).toBe(`eq.${organizationId}`);
      expect(write.url.searchParams.get('connection_type')).toBe('eq.rtsp');
      expect(write.url.searchParams.get('status')).toBe('eq.active');
      expect(write.url.searchParams.get('id')).toBe(`in.(${cameraId})`);
      const timestampColumn =
        'last_capture_failure_at' in write.values ? 'last_capture_failure_at' : 'last_seen_at';
      const filters = write.url.searchParams.getAll('or');
      expect(filters).toHaveLength(2);
      expect(filters[0]).toMatch(
        new RegExp(`^\\(${timestampColumn}\\.is\\.null,${timestampColumn}\\.lt\\.`),
      );
      if ('agent_ref' in write.values) {
        // A claim keeps its stale-owner gate independently of the resume proof.
        const cutoff = filters[0]!.slice(`(last_seen_at.is.null,last_seen_at.lt.`.length, -1);
        expect(Date.now() - Date.parse(cutoff)).toBeGreaterThanOrEqual(15 * 60_000);
      } else {
        expect(write.url.searchParams.get('agent_ref')).toBe(`eq.${agentId}`);
      }
      expect(write.url.searchParams.getAll('or')).toContain(
        `(device_info->monitoring_resumed_at.is.null,and(id.eq.${cameraId},device_info->>monitoring_resumed_at.eq."${marker}"))`,
      );
    }
  });

  it('keeps delayed active and failure reports bound to their old generation', async () => {
    const oldMarker = '2026-10-07T18:01:02.123456+00:00';
    const newMarker = '2026-10-07T18:02:03.123456+00:00';
    for (const marker of [newMarker, oldMarker]) {
      expect(
        (
          await POST(
            request({
              active_camera_ids: [activeId],
              failed_camera_ids: [failedId],
              login_rejected_camera_ids: [failedId],
              camera_resume_markers: { [activeId]: marker, [failedId]: marker },
            }),
          )
        ).status,
      ).toBe(200);
    }
    const cameraWrites = writes.filter((write) => write.url.pathname.endsWith('/cameras'));
    expect(cameraWrites).toHaveLength(6);
    for (const [index, write] of cameraWrites.entries()) {
      const marker = index < 3 ? newMarker : oldMarker;
      const cameraId = 'last_capture_failure_at' in write.values ? failedId : activeId;
      if (cameraId === failedId) {
        expect(write.values.last_capture_failure_reason).toBe('login_rejected');
      }
      expect(write.url.searchParams.getAll('or')[1]).toBe(
        `(device_info->monitoring_resumed_at.is.null,and(id.eq.${cameraId},device_info->>monitoring_resumed_at.eq."${marker}"))`,
      );
    }
  });

  it('lets old Helpers update only cameras with no resume marker', async () => {
    expect(
      (await POST(request({ active_camera_ids: [activeId], failed_camera_ids: [failedId] })))
        .status,
    ).toBe(200);
    for (const write of writes.filter((entry) => entry.url.pathname.endsWith('/cameras'))) {
      expect(write.url.searchParams.getAll('or')).toContain(
        '(device_info->monitoring_resumed_at.is.null)',
      );
    }
  });

  it.each([
    { [activeId]: null },
    { [activeId]: 'x'.repeat(65) },
    { [failedId]: '2026-10-07T18:01:02Z' },
    { invalid: '2026-10-07T18:01:02Z' },
  ])('rejects malformed or unreported camera resume proof before writing: %j', async (markers) => {
    expect(
      (await POST(request({ active_camera_ids: [activeId], camera_resume_markers: markers })))
        .status,
    ).toBe(422);
    expect(writes).toEqual([]);
  });

  it.each(['', '1', 'not a date', '2026-02-30T12:00:00Z', '\"),id.neq.null'])(
    'ignores an invalid marker without blocking other camera health or inserting filter text: %s',
    async (invalidMarker) => {
      const marker = '2026-10-07T18:01:02.123456+00:00';
      expect(
        (
          await POST(
            request({
              active_camera_ids: [activeId, failedId],
              camera_resume_markers: { [activeId]: marker, [failedId]: invalidMarker },
            }),
          )
        ).status,
      ).toBe(200);
      const cameraWrites = writes.filter((write) => write.url.pathname.endsWith('/cameras'));
      expect(cameraWrites).toHaveLength(2);
      for (const write of cameraWrites) {
        expect(write.url.searchParams.getAll('or')).toContain(
          `(device_info->monitoring_resumed_at.is.null,and(id.eq.${activeId},device_info->>monitoring_resumed_at.eq."${marker}"))`,
        );
      }
    },
  );

  it('reports only explicit owner-scoped failures without changing last frame or ownership', async () => {
    const response = await POST(request({ failed_camera_ids: [failedId, failedId] }));

    expect(response.status).toBe(200);
    const cameraWrites = writes.filter((write) => write.url.pathname.endsWith('/cameras'));
    expect(cameraWrites).toHaveLength(1);
    const failure = cameraWrites[0]!;
    const reportedAt = failure.values.last_capture_failure_at;
    expect(typeof reportedAt).toBe('string');
    expect(Number.isFinite(Date.parse(String(reportedAt)))).toBe(true);
    expect(failure.values).toEqual({
      last_capture_failure_at: reportedAt,
      last_capture_failure_reason: null,
    });
    expect(Object.fromEntries(failure.url.searchParams)).toEqual({
      organization_id: `eq.${organizationId}`,
      agent_ref: `eq.${agentId}`,
      connection_type: 'eq.rtsp',
      status: 'eq.active',
      id: `in.(${failedId})`,
      or: '(device_info->monitoring_resumed_at.is.null)',
    });
    expect(failure.url.searchParams.getAll('or')).toEqual([
      `(last_capture_failure_at.is.null,last_capture_failure_at.lt.${String(reportedAt)})`,
      '(device_info->monitoring_resumed_at.is.null)',
    ]);
  });

  it('keeps active proof and failure independent and prevents delayed writes from regressing either timestamp', async () => {
    const response = await POST(
      request({ active_camera_ids: [activeId], failed_camera_ids: [failedId] }),
    );
    expect(response.status).toBe(200);
    const live = writes.find((write) => 'last_seen_at' in write.values)!;
    const failure = writes.find((write) => 'last_capture_failure_at' in write.values)!;
    expect(live.values).toEqual({ last_seen_at: failure.values.last_capture_failure_at });
    expect(live.url.searchParams.get('id')).toBe(`in.(${activeId})`);
    expect(live.url.searchParams.get('agent_ref')).toBe(`eq.${agentId}`);
    expect(live.url.searchParams.get('or')).toBe(
      `(last_seen_at.is.null,last_seen_at.lt.${String(live.values.last_seen_at)})`,
    );
    expect(failure.url.searchParams.get('id')).toBe(`in.(${failedId})`);
    // Failure reporting cannot add another stale-owner claim.
    expect(writes.filter((write) => 'agent_ref' in write.values)).toHaveLength(1);
  });

  it('writes login and generic failures separately with the same owner, freshness and resume fences', async () => {
    const marker = '2026-10-07T18:01:02.123456+00:00';
    const response = await POST(
      request({
        failed_camera_ids: [activeId, failedId, failedId],
        login_rejected_camera_ids: [failedId, failedId],
        camera_resume_markers: { [activeId]: marker, [failedId]: marker },
      }),
    );
    expect(response.status).toBe(200);
    const cameraWrites = writes.filter((write) => write.url.pathname.endsWith('/cameras'));
    expect(cameraWrites).toHaveLength(2);
    for (const [id, reason] of [
      [activeId, null],
      [failedId, 'login_rejected'],
    ] as const) {
      const failure = cameraWrites.find(
        (write) => write.url.searchParams.get('id') === `in.(${id})`,
      )!;
      const reportedAt = cameraWrites[0]!.values.last_capture_failure_at;
      expect(failure.values).toEqual({
        last_capture_failure_at: reportedAt,
        last_capture_failure_reason: reason,
      });
      expect(failure.url.searchParams.get('organization_id')).toBe(`eq.${organizationId}`);
      expect(failure.url.searchParams.get('agent_ref')).toBe(`eq.${agentId}`);
      expect(failure.url.searchParams.get('connection_type')).toBe('eq.rtsp');
      expect(failure.url.searchParams.get('status')).toBe('eq.active');
      expect(failure.url.searchParams.getAll('or')).toEqual([
        `(last_capture_failure_at.is.null,last_capture_failure_at.lt.${String(reportedAt)})`,
        `(device_info->monitoring_resumed_at.is.null,and(id.eq.${id},device_info->>monitoring_resumed_at.eq."${marker}"))`,
      ]);
    }
  });

  it('clears a prior login reason in the same write as a later unspecified failure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-08T12:00:00Z'));
      expect(
        (
          await POST(
            request({
              failed_camera_ids: [failedId],
              login_rejected_camera_ids: [failedId],
            }),
          )
        ).status,
      ).toBe(200);
      vi.setSystemTime(new Date('2026-10-08T12:00:01Z'));
      expect((await POST(request({ failed_camera_ids: [failedId] }))).status).toBe(200);
      const failures = writes.filter((write) => 'last_capture_failure_at' in write.values);
      expect(failures.map((write) => write.values)).toEqual([
        {
          last_capture_failure_at: '2026-10-08T12:00:00.000Z',
          last_capture_failure_reason: 'login_rejected',
        },
        { last_capture_failure_at: '2026-10-08T12:00:01.000Z', last_capture_failure_reason: null },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: 'no corresponding failure', body: { login_rejected_camera_ids: [failedId] } },
    {
      name: 'a different failed camera',
      body: { failed_camera_ids: [failedId], login_rejected_camera_ids: [activeId] },
    },
    {
      name: 'contradictory live evidence',
      body: {
        active_camera_ids: [failedId],
        failed_camera_ids: [failedId],
        login_rejected_camera_ids: [failedId],
      },
    },
    {
      name: 'a malformed UUID',
      body: { failed_camera_ids: [failedId], login_rejected_camera_ids: ['not-a-camera-id'] },
    },
    {
      name: 'more than 200 IDs',
      body: {
        failed_camera_ids: [failedId],
        login_rejected_camera_ids: Array.from({ length: 201 }, () => failedId),
      },
    },
    {
      name: 'null instead of a list',
      body: { failed_camera_ids: [failedId], login_rejected_camera_ids: null },
    },
  ])('rejects login-failure subsets with $name before writing', async ({ body }) => {
    expect((await POST(request(body))).status).toBe(422);
    expect(writes).toEqual([]);
  });

  it('rejects contradictory live/failed evidence before updating even the agent heartbeat', async () => {
    const response = await POST(
      request({ active_camera_ids: [activeId], failed_camera_ids: [activeId] }),
    );
    expect(response.status).toBe(422);
    expect(writes).toEqual([]);
  });

  it.each([
    ['malformed IDs', ['not-a-camera-id']],
    ['more than 200 IDs', Array.from({ length: 201 }, () => failedId)],
    ['null instead of a list', null],
  ])('rejects %s without persisting a heartbeat', async (_name, failedIds) => {
    const response = await POST(request({ failed_camera_ids: failedIds }));
    expect(response.status).toBe(422);
    expect(writes).toEqual([]);
  });

  it.each([{}, { failed_camera_ids: [] }, { camera_ids: [failedId] }])(
    'does not turn omitted or configured-only cameras into capture failures: %j',
    async (body) => {
      const response = await POST(request(body));
      expect(response.status).toBe(200);
      expect(writes.every((write) => write.url.pathname.endsWith('/agents'))).toBe(true);
    },
  );

  it('allows all bounded lists and resume proofs while keeping database URLs bounded', async () => {
    const ids = (prefix: string) =>
      Array.from(
        { length: 200 },
        (_, index) => `${prefix}-1111-4111-a111-${String(index).padStart(12, '0')}`,
      );
    const activeIds = ids('22222222');
    const failedIds = ids('33333333');
    const body = {
      camera_ids: ids('11111111'),
      active_camera_ids: activeIds,
      failed_camera_ids: failedIds,
      login_rejected_camera_ids: failedIds,
      camera_resume_markers: Object.fromEntries(
        [...activeIds, ...failedIds].map((id) => [id, '2026-10-07T18:01:02.123456+00:00']),
      ),
    };
    expect(JSON.stringify(body).length).toBeGreaterThan(32 * 1024);
    const response = await POST(request(body));
    expect(response.status).toBe(200);
    const cameraWrites = writes.filter((write) => write.url.pathname.endsWith('/cameras'));
    expect(cameraWrites).toHaveLength(15);
    for (const write of cameraWrites) {
      expect(write.url.href.length).toBeLessThan(8 * 1024);
      expect(write.url.searchParams.get('id')?.split(',')).toHaveLength(40);
      expect(write.url.searchParams.getAll('or')).toHaveLength(2);
    }
    const failures = cameraWrites.filter((write) => 'last_capture_failure_at' in write.values);
    expect(failures).toHaveLength(5);
    expect(
      failures.every((write) => write.values.last_capture_failure_reason === 'login_rejected'),
    ).toBe(true);
    expect(
      failures.flatMap((write) => write.url.searchParams.get('id')!.slice(4, -1).split(',')),
    ).toEqual(failedIds);
  });

  it('keeps recording camera health when loss counters are malformed', async () => {
    const response = await POST(
      request({
        active_camera_ids: [activeId],
        failed_camera_ids: [failedId],
        silent_losses: { held_to_lens: { since_report: 'one', total: 1 } },
      }),
    );

    expect(response.status).toBe(200);
    expect(writes.filter((write) => write.url.pathname.endsWith('/cameras'))).toHaveLength(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('agent loss counters malformed', {
      agent_id: agentId,
      organization_id: organizationId,
      fields: ['silent_losses'],
    });
  });

  it('logs loss counters only after camera health is recorded, so a retried report is logged once', async () => {
    const body = {
      failed_camera_ids: [failedId],
      silent_losses: { results_rejected_4xx: { since_report: 1, total: 1 } },
      questions_by_cause: { read_failed: { since_report: 1, total: 2 } },
    };
    failCaptureWrite = true;
    expect((await POST(request(body))).status).toBe(500);
    expect(warn).not.toHaveBeenCalled();

    failCaptureWrite = false;
    expect((await POST(request(body))).status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith('agent camera silent losses', {
      agent_id: agentId,
      organization_id: organizationId,
      silent_losses: { results_rejected_4xx: { since_report: 1, total: 1 } },
    });
    expect(warn).toHaveBeenCalledWith('agent camera questions by cause', {
      agent_id: agentId,
      organization_id: organizationId,
      questions_by_cause: { read_failed: { since_report: 1, total: 2 } },
    });
  });

  it('logs a Helper that watches cameras while it cannot read what moves', async () => {
    const fault = 'Camera recognition is paused: this workspace’s AI credit is used up.';
    const response = await POST(
      request({
        active_camera_ids: [activeId],
        recognition_ready: false,
        recognition_fault: fault,
      }),
    );

    expect(response.status).toBe(200);
    expect(warn).toHaveBeenCalledWith('agent camera recognition not ready', {
      agent_id: agentId,
      organization_id: organizationId,
      watching_camera_count: 1,
      recognition_fault: fault,
    });
  });

  it('logs no reason it cannot vouch for: a missing or oversized one is left out', async () => {
    for (const recognition_fault of [undefined, null, 'x'.repeat(301), 42]) {
      warn.mockReset();
      const response = await POST(
        request({ active_camera_ids: [activeId], recognition_ready: false, recognition_fault }),
      );
      expect(response.status).toBe(200);
      expect(warn).toHaveBeenCalledWith('agent camera recognition not ready', {
        agent_id: agentId,
        organization_id: organizationId,
        watching_camera_count: 1,
      });
    }
  });

  it.each([
    ['a ready Helper', { active_camera_ids: [activeId], recognition_ready: true }],
    ['a Helper watching nothing', { recognition_ready: false }],
    ['an older Helper that does not say', { active_camera_ids: [activeId] }],
  ])('logs no readiness line for %s', async (_name, body) => {
    expect((await POST(request(body))).status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs the results a Helper is holding because the cloud refused them', async () => {
    const response = await POST(
      request({
        failed_camera_ids: [failedId],
        parked_results: { plan_required: 2, monitoring_config_changed: 0 },
      }),
    );

    expect(response.status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('agent camera results parked', {
      agent_id: agentId,
      organization_id: organizationId,
      parked_results: { plan_required: 2 },
    });
  });

  it('never fails a heartbeat over a malformed readiness flag or parked count', async () => {
    const response = await POST(
      request({
        active_camera_ids: [activeId],
        recognition_ready: 'no',
        parked_results: { plan_required: -1 },
      }),
    );

    expect(response.status).toBe(200);
    expect(writes.filter((write) => write.url.pathname.endsWith('/cameras'))).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('agent loss counters malformed', {
      agent_id: agentId,
      organization_id: organizationId,
      fields: ['parked_results'],
    });
  });

  it('stores what the Helper said about itself once camera health is recorded', async () => {
    const response = await POST(
      request({
        active_camera_ids: [activeId],
        recognition_ready: false,
        recognition_fault: 'Camera recognition is paused.',
        parked_results: { plan_required: 2 },
        silent_losses: { held_to_lens: { since_report: 1, total: 4 } },
      }),
    );

    expect(response.status).toBe(200);
    expect(upserts).toHaveLength(1);
    const [health] = upserts;
    expect(health?.url.pathname).toBe('/rest/v1/agent_health');
    expect(health?.url.searchParams.get('on_conflict')).toBe('agent_id');
    expect(health?.values).toMatchObject({
      agent_id: agentId,
      organization_id: organizationId,
      recognition_ready: false,
      recognition_fault: 'Camera recognition is paused.',
      parked_results: { plan_required: 2 },
    });
    // Current state only: loss and question counters are logged, never stored.
    expect(health?.values).not.toHaveProperty('silent_losses');
    expect(health?.values).not.toHaveProperty('questions_by_cause');
    expect(typeof health?.values.reported_at).toBe('string');
  });

  it('never fails a heartbeat because its health row could not be stored', async () => {
    failHealthWrite = true;
    const response = await POST(
      request({ active_camera_ids: [activeId], recognition_ready: true }),
    );

    expect(response.status).toBe(200);
    expect(warn).toHaveBeenCalledWith('agent health not recorded', {
      agent_id: agentId,
      organization_id: organizationId,
      error: 'relation does not exist',
    });
  });

  it('stores no health from a heartbeat whose camera health could not be recorded', async () => {
    failCaptureWrite = true;
    expect((await POST(request({ failed_camera_ids: [failedId] }))).status).toBe(500);
    expect(upserts).toHaveLength(0);
  });

  it('returns an error if recording the failure fails, so the Helper retries its health report', async () => {
    failCaptureWrite = true;
    const response = await POST(request({ failed_camera_ids: [failedId] }));
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ ok: false });
  });
});

describe('paused camera heartbeat confirmation', () => {
  it('confirms only an owned camera absent from both lists after 45 seconds', async () => {
    pauseRows = [
      { id: activeId, paused_at: new Date(Date.now() - 46_000).toISOString(), agent_ref: agentId },
      { id: failedId, paused_at: null, agent_ref: 'another-agent' },
    ];
    expect((await POST(request({ active_camera_ids: [], failed_camera_ids: [] }))).status).toBe(
      200,
    );
    expect(pauseReads).toHaveLength(1);
    const confirmation = writes.find((write) => 'pause_confirmed_at' in write.values)!;
    expect(confirmation).toBeDefined();
    for (const url of [pauseReads[0]!, confirmation.url]) {
      expect(url.searchParams.get('organization_id')).toBe('eq.' + organizationId);
      expect(url.searchParams.get('agent_ref')).toBe('eq.' + agentId);
      expect(url.searchParams.get('connection_type')).toBe('eq.rtsp');
      expect(url.searchParams.get('status')).toBe('eq.paused');
      expect(url.searchParams.get('pause_confirmed_at')).toBe('is.null');
    }
    expect(confirmation.url.searchParams.get('id')).toBe('in.(' + activeId + ')');
    expect(confirmation.values.pause_confirmed_at).toBe(writes[0]!.values.last_heartbeat_at);
    // Recheck the pause age atomically, so a resume/re-pause between read and
    // write cannot use an earlier boundary as confirmation for the new pause.
    const cutoff = new Date(
      Date.parse(String(confirmation.values.pause_confirmed_at)) - 45_000,
    ).toISOString();
    expect(confirmation.url.searchParams.get('or')).toBe(
      '(paused_at.is.null,paused_at.lte.' + cutoff + ')',
    );
  });
  it.each(['recent', 'active', 'failed'] as const)('does not confirm a %s camera', async (kind) => {
    pauseRows = [
      {
        id: activeId,
        paused_at: new Date(Date.now() - (kind === 'recent' ? 20_000 : 46_000)).toISOString(),
      },
    ];
    expect(
      (
        await POST(
          request({
            active_camera_ids: kind === 'active' ? [activeId] : [],
            failed_camera_ids: kind === 'failed' ? [activeId] : [],
          }),
        )
      ).status,
    ).toBe(200);
    expect(writes.filter((write) => 'pause_confirmed_at' in write.values)).toEqual([]);
  });
  it.each([{}, { status: 'offline', active_camera_ids: [] }])(
    'does not confirm without a live explicit report: %j',
    async (body) => {
      pauseRows = [{ id: activeId, paused_at: null }];
      expect((await POST(request(body))).status).toBe(200);
      expect(pauseReads).toEqual([]);
      expect(writes.filter((write) => 'pause_confirmed_at' in write.values)).toEqual([]);
    },
  );
  it.each(['read', 'write'] as const)(
    'keeps heartbeat successful when pause %s fails',
    async (phase) => {
      pauseRows = [{ id: activeId, paused_at: null }];
      failPauseRead = phase === 'read';
      failPauseWrite = phase === 'write';
      expect((await POST(request({ active_camera_ids: [] }))).status).toBe(200);
      expect(warn).toHaveBeenCalledWith('heartbeat pause confirmation not recorded', {
        agent_id: agentId,
        code: '42703',
      });
    },
  );
  it('bounds pause writes into batches of 40', async () => {
    pauseRows = Array.from({ length: 81 }, (_, i) => ({
      id: 'aa300000-0000-4000-8000-' + String(i).padStart(12, '0'),
      paused_at: null,
    }));
    expect((await POST(request({ active_camera_ids: [] }))).status).toBe(200);
    const confirmations = writes.filter((write) => 'pause_confirmed_at' in write.values);
    expect(confirmations).toHaveLength(3);
    expect(
      confirmations.map((write) => write.url.searchParams.get('id')!.split(',').length),
    ).toEqual([40, 40, 1]);
  });
});
