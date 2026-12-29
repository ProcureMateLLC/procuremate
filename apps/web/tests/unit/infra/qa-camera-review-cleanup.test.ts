import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ client: null as SupabaseClient | null }));
vi.mock('../../e2e/helpers/qa-org', () => ({
  QA_ADMIN_EMAIL: 'qa@example.invalid',
  qaOrgId: () => Promise.resolve('00000000-0000-4000-8000-000000000001'),
  qaServiceClient: () => {
    if (!state.client) throw new Error('Missing test client');
    return state.client;
  },
}));

const organizationId = '00000000-0000-4000-8000-000000000001';
const cameraId = '00000000-0000-4000-8000-000000000002';
const roomId = '00000000-0000-4000-8000-000000000003';
const fixture = {
  suite: 'camera-review-v1',
  repository: 'ProcureMateLLC/procuremate',
  roomName: 'QA Review Bay cleanup',
  owner: { kind: 'github', runId: '36357973414', attempt: 2 },
};

function harness(ownedFixtureCount = 1) {
  const requests: { url: URL; method: string }[] = [];
  const transport: typeof fetch = (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? 'GET';
    requests.push({ url, method });
    expect(url.hostname).toBe('qa-fixture.invalid');
    expect(url.searchParams.get('organization_id')).toBe(`eq.${organizationId}`);
    // The database column can be absent; even a nullness filter would fail.
    if (url.searchParams.has('connection_credentials')) {
      return Promise.resolve(
        Response.json({ message: 'column connection_credentials does not exist' }, { status: 400 }),
      );
    }
    const table = url.pathname.split('/').at(-1);
    if (method === 'HEAD') {
      return Promise.resolve(
        new Response(null, {
          headers: { 'content-range': `0-0/${table === 'cameras' ? ownedFixtureCount : 0}` },
        }),
      );
    }
    if (method === 'DELETE') {
      if (table === 'cameras') {
        expect(url.searchParams.get('id')).toBe(`eq.${cameraId}`);
        expect(url.searchParams.get('room_id')).toBe(`eq.${roomId}`);
        expect(url.searchParams.get('connection_type')).toBe('eq.webcam');
        for (const field of ['agent_id', 'agent_ref', 'ip_address', 'rtsp_url']) {
          expect(url.searchParams.get(field)).toBe('is.null');
        }
        expect(url.searchParams.get('device_info')).toBe(
          `cs.${JSON.stringify({ qa_camera_fixture: fixture })}`,
        );
      } else {
        expect(table).toBe('rooms');
        expect(url.searchParams.get('id')).toBe(`eq.${roomId}`);
        expect(url.searchParams.get('name')).toBe(`eq.${fixture.roomName}`);
      }
      return Promise.resolve(Response.json([{ id: table === 'cameras' ? cameraId : roomId }]));
    }
    if (table === 'rooms') return Promise.resolve(Response.json({ name: fixture.roomName }));
    if (table === 'inference_results' || table === 'inventory_items') {
      return Promise.resolve(Response.json([], { headers: { 'content-range': '*/0' } }));
    }
    expect(table).toBe('cameras');
    return Promise.resolve(
      Response.json({
        id: cameraId,
        organization_id: organizationId,
        room_id: roomId,
        connection_type: 'webcam',
        agent_id: null,
        agent_ref: null,
        ip_address: null,
        rtsp_url: null,
        device_info: { qa_camera_fixture: fixture },
      }),
    );
  };
  state.client = createClient('https://qa-fixture.invalid', 'test-only-placeholder', {
    global: { fetch: transport },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return requests;
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('GITHUB_ACTIONS', 'true');
  vi.stubEnv('GITHUB_REPOSITORY', 'ProcureMateLLC/procuremate');
  vi.stubEnv('GITHUB_RUN_ID', fixture.owner.runId);
  vi.stubEnv('GITHUB_RUN_ATTEMPT', String(fixture.owner.attempt));
});

afterEach(() => {
  vi.unstubAllEnvs();
  state.client = null;
});

describe('QA review bay cleanup database adapter', () => {
  it('cleans an owned empty fixture without the retired credential column', async () => {
    const requests = harness();
    const { teardownReviewBay } = await import('../../e2e/helpers/qa-camera-review');
    await teardownReviewBay(cameraId);
    expect(
      requests.filter((request) => request.method === 'DELETE').map(({ url }) => url.pathname),
    ).toEqual(['/rest/v1/cameras', '/rest/v1/rooms']);
  });

  it('refuses cleanup if the ownership count changes before teardown', async () => {
    const requests = harness(0);
    const { teardownReviewBay } = await import('../../e2e/helpers/qa-camera-review');
    await expect(teardownReviewBay(cameraId)).rejects.toThrow('changed ownership');
    expect(requests.some((request) => request.method === 'DELETE')).toBe(false);
  });
});
