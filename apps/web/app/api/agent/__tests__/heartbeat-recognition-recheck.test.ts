import { createClient } from '@supabase/supabase-js';
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../heartbeat/route';

const { authenticateAgent, createServiceRoleClient, getEnv } = vi.hoisted(() => ({
  authenticateAgent: vi.fn(),
  createServiceRoleClient: vi.fn(),
  getEnv: vi.fn(),
}));

vi.mock('@/lib/agent/auth', () => ({ authenticateAgent }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient }));
vi.mock('@/lib/env', () => ({ getEnv }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn().mockResolvedValue(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), alert: vi.fn() },
}));

const agentId = '11111111-1111-4111-a111-111111111111';
const organizationId = '22222222-2222-4222-a222-222222222222';
const configured = {
  GEMINI_API_KEY: 'synthetic-key',
  GEMINI_PRICE_INPUT_MICROS_PER_MTOK: 300_000,
  GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: 2_500_000,
  CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: organizationId,
};

function request(body: Record<string, unknown>): NextRequest {
  return new Request('https://app.example/api/agent/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  authenticateAgent.mockResolvedValue({ agentId, organizationId });
  getEnv.mockReturnValue(configured);
  // The real PostgREST builder; only its network boundary is replaced.
  const client = createClient('https://heartbeat-recheck.invalid', 'synthetic-test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) => {
        const outgoing = new Request(input, init);
        if (outgoing.method === 'PATCH')
          return Promise.resolve(new Response(null, { status: 204 }));
        return Promise.resolve(
          new Response(JSON.stringify([]), { headers: { 'Content-Type': 'application/json' } }),
        );
      },
    },
  });
  createServiceRoleClient.mockReturnValue(client);
});

async function reply(body: Record<string, unknown>): Promise<unknown> {
  const response = await POST(request(body));
  expect(response.status).toBe(200);
  return response.json();
}

describe('heartbeat recognition recheck', () => {
  it('asks a Helper that is not reading to check again once its workspace can be read', async () => {
    await expect(reply({ recognition_ready: false })).resolves.toEqual({
      ok: true,
      data: { heartbeat: 'recorded', recheck_recognition: true },
    });
  });

  it('answers as before for a reading Helper, an older Helper and a workspace not switched on', async () => {
    const plain = { ok: true, data: { heartbeat: 'recorded' } };
    await expect(reply({ recognition_ready: true })).resolves.toEqual(plain);
    await expect(reply({})).resolves.toEqual(plain);
    getEnv.mockReturnValue({ ...configured, CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: '' });
    await expect(reply({ recognition_ready: false })).resolves.toEqual(plain);
  });

  it('never fails a heartbeat when the environment cannot be read', async () => {
    getEnv.mockImplementation(() => {
      throw new Error('invalid environment');
    });
    await expect(reply({ recognition_ready: false })).resolves.toEqual({
      ok: true,
      data: { heartbeat: 'recorded' },
    });
  });
});
