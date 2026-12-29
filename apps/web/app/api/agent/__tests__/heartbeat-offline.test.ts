import { createClient } from '@supabase/supabase-js';
import type { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../heartbeat/route';

const { authenticateAgent, createServiceRoleClient, info, warn } = vi.hoisted(() => ({
  authenticateAgent: vi.fn(),
  createServiceRoleClient: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@/lib/agent/auth', () => ({ authenticateAgent }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn().mockResolvedValue(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info, warn, alert: vi.fn() } }));

const agentId = '11111111-1111-4111-a111-111111111111';
const organizationId = '22222222-2222-4222-a222-222222222222';
const activeId = '33333333-3333-4333-a333-333333333333';
const failedId = '44444444-4444-4444-a444-444444444444';
const revokedId = '55555555-5555-4555-a555-555555555555';
const heartbeatAt = '2026-10-18T12:00:00.000Z';
interface DatabaseRequest {
  url: URL;
  method: string;
  values: Record<string, unknown> | undefined;
}
let databaseRequests: DatabaseRequest[];

function request(body?: Record<string, unknown>): NextRequest {
  return new Request('https://app.example/api/agent/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }) as NextRequest;
}

beforeEach(() => {
  databaseRequests = [];
  info.mockReset();
  warn.mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(heartbeatAt));
  authenticateAgent.mockResolvedValue({ agentId, organizationId });
  // Use the real PostgREST builder and replace only its network boundary.
  // Capturing reads as well as writes proves offline reports never try to relink.
  const client = createClient('https://heartbeat-offline.invalid', 'synthetic-test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const outgoing = new Request(input, init);
        const url = new URL(outgoing.url);
        const values =
          outgoing.method === 'PATCH'
            ? (JSON.parse(await outgoing.text()) as Record<string, unknown>)
            : undefined;
        databaseRequests.push({ url, method: outgoing.method, values });
        if (outgoing.method === 'PATCH') return new Response(null, { status: 204 });
        return new Response(JSON.stringify([{ id: revokedId }]), {
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  });
  createServiceRoleClient.mockReturnValue(client);
});

afterEach(() => vi.useRealTimers());

describe('final offline heartbeat', () => {
  it('records offline and its version without refreshing liveness, and logs the stop reason', async () => {
    const response = await POST(
      request({
        status: 'offline',
        agent_version: '0.3.18',
        stop_reason: 'system_shutdown',
        future_field: 'tolerated by the non-strict heartbeat schema',
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: { heartbeat: 'recorded' } });
    expect(databaseRequests.map((entry) => [entry.method, entry.url.pathname])).toEqual([
      ['PATCH', '/rest/v1/agents'],
      ['POST', '/rest/v1/agent_health'],
      ['PATCH', '/rest/v1/agents'],
      ['POST', '/rest/v1/rpc/record_agent_health'],
    ]);
    const update = databaseRequests[0]!;
    expect(update.method).toBe('PATCH');
    expect(update.url.pathname).toBe('/rest/v1/agents');
    expect(update.url.searchParams.get('id')).toBe(`eq.${agentId}`);
    expect(update.values).toEqual({ status: 'offline', agent_version: '0.3.18' });
    expect(update.values).not.toHaveProperty('last_heartbeat_at');
    expect(info).toHaveBeenCalledExactlyOnceWith('agent stopped', {
      agent_id: agentId,
      organization_id: organizationId,
      reason: 'system_shutdown',
    });
  });

  it('skips every camera write and relink read even when the final report includes camera health', async () => {
    const marker = '2026-10-18T11:00:00.000Z';
    const response = await POST(
      request({
        status: 'offline',
        stop_reason: 'restart',
        camera_ids: [activeId, failedId],
        active_camera_ids: [activeId],
        failed_camera_ids: [failedId],
        login_rejected_camera_ids: [failedId],
        camera_resume_markers: { [activeId]: marker, [failedId]: marker },
      }),
    );

    expect(response.status).toBe(200);
    expect(databaseRequests.map((entry) => [entry.method, entry.url.pathname])).toEqual([
      ['PATCH', '/rest/v1/agents'],
      ['POST', '/rest/v1/agent_health'],
      ['PATCH', '/rest/v1/agents'],
      ['POST', '/rest/v1/rpc/record_agent_health'],
    ]);
    expect(databaseRequests[0]!.values).toEqual({ status: 'offline' });
  });

  it.each(['evil', { error: 'unbounded runtime detail' }, undefined])(
    'logs unknown for an unrecognized, non-string or omitted stop reason: %j',
    async (reason) => {
      const response = await POST(request({ status: 'offline', stop_reason: reason }));

      expect(response.status).toBe(200);
      expect(info).toHaveBeenCalledExactlyOnceWith('agent stopped', {
        agent_id: agentId,
        organization_id: organizationId,
        reason: 'unknown',
      });
    },
  );

  it.each(['online', undefined])(
    'keeps online liveness, camera writes and relinking unchanged for status %s',
    async (status) => {
      const response = await POST(
        request({
          status,
          agent_version: '0.3.17',
          camera_ids: [activeId, failedId],
          active_camera_ids: [activeId],
          failed_camera_ids: [failedId],
          stop_reason: 'system_shutdown',
        }),
      );

      expect(response.status).toBe(200);
      expect(databaseRequests[0]!.values).toEqual({
        last_heartbeat_at: heartbeatAt,
        status: 'online',
        agent_version: '0.3.17',
      });
      const relinkReads = databaseRequests.filter(
        (entry) => entry.method === 'GET' && entry.url.pathname.endsWith('/agents'),
      );
      expect(relinkReads).toHaveLength(1);
      expect(relinkReads[0]!.url.searchParams.get('status')).toBe('eq.revoked');
      const cameraWrites = databaseRequests.filter(
        (entry) => entry.method === 'PATCH' && entry.url.pathname.endsWith('/cameras'),
      );
      expect(cameraWrites.map((entry) => entry.values)).toEqual([
        { agent_ref: agentId },
        { agent_ref: agentId },
        { last_seen_at: heartbeatAt },
        { last_capture_failure_at: heartbeatAt, last_capture_failure_reason: null },
      ]);
      expect(info).not.toHaveBeenCalled();
    },
  );

  it('keeps the zero-byte 0.3.17 heartbeat online: it refreshes the agent and records its health', async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(databaseRequests.map((entry) => [entry.method, entry.url.pathname])).toEqual([
      ['PATCH', '/rest/v1/agents'],
      ['POST', '/rest/v1/agent_health'],
      ['POST', '/rest/v1/rpc/record_agent_health'],
    ]);
    expect(databaseRequests[0]!.values).toEqual({
      last_heartbeat_at: heartbeatAt,
      status: 'online',
    });
    expect(info).not.toHaveBeenCalled();
  });

  it('retains the final dropped-results, silent-loss and question-counter log lines', async () => {
    const response = await POST(
      request({
        status: 'offline',
        stop_reason: 'app_quit',
        dropped_results_total: 5,
        dropped_results_since_report: 2,
        silent_losses: { results_rejected_4xx: { since_report: 1, total: 3 } },
        questions_by_cause: { read_failed: { since_report: 2, total: 4 } },
      }),
    );

    expect(response.status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledWith('agent offline buffer dropped results', {
      agent_id: agentId,
      dropped_results_total: 5,
      dropped_results_since_report: 2,
    });
    expect(warn).toHaveBeenCalledWith('agent camera silent losses', {
      agent_id: agentId,
      organization_id: organizationId,
      silent_losses: { results_rejected_4xx: { since_report: 1, total: 3 } },
    });
    expect(warn).toHaveBeenCalledWith('agent camera questions by cause', {
      agent_id: agentId,
      organization_id: organizationId,
      questions_by_cause: { read_failed: { since_report: 2, total: 4 } },
    });
  });
});
