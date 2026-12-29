import { createClient } from '@supabase/supabase-js';
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../heartbeat/route';

const { authenticateAgent, createServiceRoleClient, checkRateLimit, warn, alert } = vi.hoisted(
  () => ({
    authenticateAgent: vi.fn(),
    createServiceRoleClient: vi.fn(),
    checkRateLimit:
      vi.fn<(limiter: { name: string }, identifier: string) => Promise<Response | null>>(),
    warn: vi.fn(),
    alert: vi.fn(),
  }),
);
vi.mock('@/lib/agent/auth', () => ({ authenticateAgent }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit,
  rateLimiters: {
    standard: { name: 'standard' },
    agentTelemetryAlert: { name: 'agent-telemetry-alert' },
  },
}));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn, alert, info: vi.fn() } }));

const agentId = '11111111-1111-4111-a111-111111111111';
const organizationId = '22222222-2222-4222-a222-222222222222';
const cameraId = '33333333-3333-4333-a333-333333333333';
const runId = '44444444-4444-4444-a444-444444444444';
interface Call {
  url: URL;
  method: string;
  values: Record<string, unknown>;
}
let calls: Call[];
let failRpc: boolean;
let failStopWrite: boolean;
let client: ReturnType<typeof createClient>;

function request(body: Record<string, unknown>): NextRequest {
  return new Request('https://app.example/api/agent/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as NextRequest;
}
const rpcCalls = () =>
  calls.filter((call) => call.url.pathname.endsWith('/rpc/record_agent_health'));

beforeEach(() => {
  calls = [];
  failRpc = false;
  failStopWrite = false;
  warn.mockReset();
  alert.mockReset();
  checkRateLimit.mockReset().mockResolvedValue(null);
  authenticateAgent.mockResolvedValue({ agentId, organizationId });
  client = createClient('https://telemetry.invalid', 'synthetic-test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const outgoing = new Request(input, init);
        const url = new URL(outgoing.url);
        const text = await outgoing.text();
        const values = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        calls.push({ url, method: outgoing.method, values });
        if (url.pathname.endsWith('/rpc/record_agent_health'))
          return new Response(
            JSON.stringify(
              failRpc
                ? { code: 'XX000', message: 'synthetic failure' }
                : { cameras_recorded: 0, lifecycle_recorded: true },
            ),
            { status: failRpc ? 500 : 200, headers: { 'Content-Type': 'application/json' } },
          );
        if (outgoing.method === 'PATCH') {
          if (failStopWrite && 'last_stopped_at' in values)
            return new Response(
              JSON.stringify({ code: '42703', message: 'synthetic missing column' }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            );
          return new Response(null, { status: 204 });
        }
        if (outgoing.method === 'POST') return new Response(null, { status: 201 });
        return new Response('[]', { headers: { 'Content-Type': 'application/json' } });
      },
    },
  });
  createServiceRoleClient.mockReturnValue(client);
});

describe('hourly heartbeat telemetry', () => {
  it('keeps the legacy response and stores delta counters on old Helpers', async () => {
    const response = await POST(
      request({
        agent_version: '0.3.17',
        silent_losses: { held_to_lens: { since_report: 1, total: 8 } },
        questions_by_cause: { read_failed: { since_report: 2, total: 9 } },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: { heartbeat: 'recorded' } });
    expect(rpcCalls()).toHaveLength(1);
    expect(rpcCalls()[0]!.values).toMatchObject({
      p_agent_id: agentId,
      p_organization_id: organizationId,
      p_agent_counters: { heartbeats: 1, loss_held_to_lens: 1, question_read_failed: 2 },
      p_camera_counters: null,
      p_lifecycle: null,
    });
    expect(warn).toHaveBeenCalledWith('agent camera silent losses', expect.any(Object));
    expect(warn).toHaveBeenCalledWith('agent camera questions by cause', expect.any(Object));
  });
  it('records a final offline lifecycle without renewing liveness', async () => {
    expect(
      (
        await POST(
          request({
            status: 'offline',
            stop_reason: 'system_shutdown',
            run_id: runId,
            agent_version: '0.3.18',
          }),
        )
      ).status,
    ).toBe(200);
    const agentWrites = calls.filter(
      (call) => call.method === 'PATCH' && call.url.pathname.endsWith('/agents'),
    );
    expect(agentWrites.some((call) => call.values.status === 'offline')).toBe(true);
    expect(agentWrites.every((call) => !('last_heartbeat_at' in call.values))).toBe(true);
    const stopped = agentWrites.find((call) => 'last_stopped_at' in call.values)!;
    expect(stopped).toBeDefined();
    expect(stopped.values.last_stop_reason).toBe('system_shutdown');
    expect(Number.isFinite(Date.parse(String(stopped.values.last_stopped_at)))).toBe(true);
    expect(rpcCalls()[0]!.values.p_lifecycle).toEqual({
      kind: 'stopped',
      run_id: runId,
      reason: 'system_shutdown',
      agent_version: '0.3.18',
    });
  });
  it('sends a previous exit as a started event and records per-camera counters', async () => {
    const previous = { kind: 'crash', exit_code: 3221225477, consecutive_crashes: 3 };
    expect(
      (
        await POST(
          request({
            previous_exit: previous,
            run_id: runId,
            camera_counters: { [cameraId]: { frames: 12, reads: 0 } },
          }),
        )
      ).status,
    ).toBe(200);
    expect(rpcCalls()[0]!.values.p_lifecycle).toEqual({
      kind: 'started',
      run_id: runId,
      previous_exit: previous,
    });
    expect(rpcCalls()[0]!.values.p_camera_counters).toEqual({ [cameraId]: { frames: 12 } });
  });
  it('keeps heartbeat successful and raises an issue on a returned storage error', async () => {
    failRpc = true;
    expect((await POST(request({}))).status).toBe(200);
    expect(alert).toHaveBeenCalledWith('agent health telemetry not recorded', {
      agent_id: agentId,
      organization_id: organizationId,
      code: 'XX000',
    });
  });
  it('keeps a suppressed telemetry failure as a warning without failing liveness', async () => {
    failRpc = true;
    checkRateLimit
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request({}))).status).toBe(200);
    expect(checkRateLimit).toHaveBeenLastCalledWith(
      { name: 'agent-telemetry-alert' },
      `${agentId}:XX000`,
    );
    expect(alert).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('agent health telemetry not recorded', {
      agent_id: agentId,
      organization_id: organizationId,
      code: 'XX000',
    });
  });
  it('isolates the alert limiter by agent and sanitized error code', async () => {
    failRpc = true;
    failStopWrite = true;
    expect((await POST(request({ status: 'offline' }))).status).toBe(200);
    const otherAgent = '55555555-5555-4555-a555-555555555555';
    authenticateAgent.mockResolvedValue({ agentId: otherAgent, organizationId });
    expect((await POST(request({}))).status).toBe(200);
    expect(
      checkRateLimit.mock.calls
        .filter(([limiter]) => limiter.name === 'agent-telemetry-alert')
        .map(([, key]) => key),
    ).toEqual([`${agentId}:42703`, `${agentId}:XX000`, `${otherAgent}:XX000`]);
  });
  it('stops alerting when telemetry writes recover without consuming the alert limit', async () => {
    failRpc = true;
    expect((await POST(request({}))).status).toBe(200);
    failRpc = false;
    expect((await POST(request({}))).status).toBe(200);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(checkRateLimit).toHaveBeenCalledTimes(3);
    expect(rpcCalls()).toHaveLength(2);
  });
  it('keeps heartbeat successful if checking the alert throttle unexpectedly throws', async () => {
    failRpc = true;
    checkRateLimit.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('limit failed'));
    expect((await POST(request({}))).status).toBe(200);
    expect(alert).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('agent health telemetry not recorded', {
      agent_id: agentId,
      organization_id: organizationId,
      code: 'XX000',
    });
  });
  it('keeps heartbeat successful when the RPC throws', async () => {
    vi.spyOn(client, 'rpc').mockImplementationOnce(() => {
      throw new Error('synthetic failure');
    });
    expect((await POST(request({}))).status).toBe(200);
    expect(alert).toHaveBeenCalledWith('agent health telemetry not recorded', {
      agent_id: agentId,
      organization_id: organizationId,
      code: 'unknown',
    });
  });
  it('warns about malformed camera counters but still records agent and lifecycle data', async () => {
    expect(
      (
        await POST(
          request({
            camera_counters: { [cameraId]: { Frames: 1 } },
            run_id: runId,
            previous_exit: { kind: 'unclean' },
          }),
        )
      ).status,
    ).toBe(200);
    expect(warn).toHaveBeenCalledWith(
      'agent loss counters malformed',
      expect.objectContaining({ fields: ['camera_counters'] }),
    );
    expect(rpcCalls()[0]!.values.p_agent_counters).toEqual({ heartbeats: 1 });
    expect(rpcCalls()[0]!.values.p_camera_counters).toBeNull();
    expect(rpcCalls()[0]!.values.p_lifecycle).toMatchObject({ kind: 'started' });
  });
  it('makes one RPC call for a heartbeat with no new fields', async () => {
    expect((await POST(request({}))).status).toBe(200);
    expect(rpcCalls()).toHaveLength(1);
    expect(rpcCalls()[0]!.values.p_agent_counters).toEqual({ heartbeats: 1 });
  });
  it('trims oversized maps without dropping the lifecycle event', async () => {
    const causes = Object.fromEntries(
      Array.from({ length: 32 }, (_, i) => ['cause_' + i, { since_report: 1, total: 1 }]),
    );
    expect(
      (
        await POST(
          request({
            silent_losses: causes,
            questions_by_cause: causes,
            dropped_results_since_report: 1,
            queued_results: 2,
            recognition_ready: false,
            run_id: runId,
            previous_exit: { kind: 'unclean' },
          }),
        )
      ).status,
    ).toBe(200);
    expect(warn).toHaveBeenCalledWith('agent health counters trimmed', {
      agent_id: agentId,
      organization_id: organizationId,
      dropped: 4,
    });
    expect(Object.keys(rpcCalls()[0]!.values.p_agent_counters as object)).toHaveLength(64);
    expect(rpcCalls()[0]!.values.p_lifecycle).toMatchObject({ kind: 'started' });
  });
  it('does not fail the final heartbeat when stop metadata columns are unavailable', async () => {
    failStopWrite = true;
    expect((await POST(request({ status: 'offline', stop_reason: 'app_quit' }))).status).toBe(200);
    expect(calls.some((call) => call.method === 'PATCH' && call.values.status === 'offline')).toBe(
      true,
    );
    expect(alert).toHaveBeenCalledWith('agent health telemetry not recorded', {
      agent_id: agentId,
      organization_id: organizationId,
      code: '42703',
    });
  });
});
