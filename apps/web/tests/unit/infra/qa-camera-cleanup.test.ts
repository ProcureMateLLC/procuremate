import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';

const organizationId = '00000000-0000-0000-0000-000000000001';
const cameraId = '00000000-0000-0000-0000-000000000002';
const roomId = '00000000-0000-0000-0000-000000000003';
const questionId = '00000000-0000-0000-0000-000000000004';
const fixture = {
  suite: 'argus-camera-v1',
  repository: 'ProcureMateLLC/procuremate',
  roomName: 'QA Argus Stock Bay mukfo11w',
  owner: { kind: 'github', runId: '36356617504', attempt: 1 },
};

function harness(
  options: {
    runStatus?: string;
    githubStatus?: number;
    questionTagged?: boolean;
    deleteQuestionStatus?: number;
    deletedQuestionCount?: number;
  } = {},
) {
  const requests: { url: URL; method: string }[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? 'GET';
    requests.push({ url, method });
    if (url.hostname === 'api.github.com') {
      expect(url.pathname).toBe(
        '/repos/ProcureMateLLC/procuremate/actions/runs/36356617504/attempts/1',
      );
      return Response.json(
        {
          id: 36356617504,
          run_attempt: 1,
          status: options.runStatus ?? 'completed',
          conclusion: 'cancelled',
          path: '.github/workflows/test.yml',
          repository: { full_name: 'ProcureMateLLC/procuremate' },
        },
        { status: options.githubStatus ?? 200 },
      );
    }
    expect(url.hostname).toBe('qa-fixture.invalid');
    expect(url.searchParams.get('organization_id')).toBe(`eq.${organizationId}`);
    const table = url.pathname.split('/').at(-1);
    if (method === 'HEAD') {
      return new Response(null, {
        headers: { 'content-range': `0-0/${table === 'cameras' ? 1 : 0}` },
      });
    }
    if (method === 'DELETE') {
      if (table === 'inference_results') {
        expect(url.searchParams.get('camera_id')).toBe(`eq.${cameraId}`);
        expect(url.searchParams.get('status')).toBe('in.(needs_review,discarded)');
        expect(url.searchParams.get('summary')).toBe(
          `cs.${JSON.stringify({ qa_camera_fixture: cameraId })}`,
        );
        if (options.deleteQuestionStatus)
          return Response.json(
            { message: 'fixture delete refused' },
            { status: options.deleteQuestionStatus },
          );
        return Response.json(options.deletedQuestionCount === 0 ? [] : [{ id: questionId }]);
      }
      expect(table).toBe('cameras');
      expect(url.searchParams.get('id')).toBe(`eq.${cameraId}`);
      expect(url.searchParams.get('connection_type')).toBe('eq.webcam');
      for (const field of ['agent_id', 'agent_ref', 'ip_address', 'rtsp_url']) {
        expect(url.searchParams.get(field)).toBe('is.null');
      }
      expect(url.searchParams.get('device_info')).toBe(
        `cs.${JSON.stringify({ qa_camera_fixture: fixture })}`,
      );
      return Response.json([{ id: cameraId }]);
    }
    if (table === 'rooms') return Response.json({ name: fixture.roomName });
    if (table === 'inference_results')
      return Response.json(
        [
          {
            id: questionId,
            status: 'needs_review',
            summary: options.questionTagged === false ? {} : { qa_camera_fixture: cameraId },
          },
        ],
        { headers: { 'content-range': '0-0/1' } },
      );
    expect(table).toBe('cameras');
    if (!url.searchParams.has('id'))
      return Response.json([{ id: cameraId, device_info: { qa_camera_fixture: fixture } }], {
        headers: { 'content-range': '0-0/1' },
      });
    return Response.json({
      id: cameraId,
      organization_id: organizationId,
      room_id: roomId,
      connection_type: 'webcam',
      agent_id: null,
      agent_ref: null,
      ip_address: null,
      rtsp_url: null,
      device_info: { qa_camera_fixture: fixture },
    });
  };
  vi.stubGlobal('fetch', transport);
  const sb = createClient('https://qa-fixture.invalid', 'test-only-placeholder', {
    global: { fetch: transport },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return { sb, requests };
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('GITHUB_ACTIONS', 'true');
  vi.stubEnv('GITHUB_REPOSITORY', 'ProcureMateLLC/procuremate');
  vi.stubEnv('GITHUB_RUN_ID', '36357973414');
  vi.stubEnv('GITHUB_RUN_ATTEMPT', '2');
  vi.stubEnv('GITHUB_TOKEN', 'test-only-placeholder');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('QA camera cleanup database adapter', () => {
  it('recovers a tagged cancelled run through the real PostgREST client, scoped on every operation', async () => {
    const { sb, requests } = harness();
    const { recoverQaCameraFixtures } = await import('../../e2e/helpers/qa-camera-cleanup');
    await recoverQaCameraFixtures(sb, organizationId);
    expect(requests.filter((r) => r.method === 'DELETE').map((r) => r.url.pathname)).toEqual([
      '/rest/v1/inference_results',
      '/rest/v1/cameras',
    ]);
    expect(requests.some(({ url }) => url.searchParams.has('connection_credentials'))).toBe(false);
  });

  it('leaves a live attempt untouched', async () => {
    const { sb, requests } = harness({ runStatus: 'in_progress' });
    const { recoverQaCameraFixtures } = await import('../../e2e/helpers/qa-camera-cleanup');
    await recoverQaCameraFixtures(sb, organizationId);
    expect(requests.some((r) => r.method === 'DELETE')).toBe(false);
  });

  it.each([
    { githubStatus: 403 },
    { questionTagged: false },
    { deleteQuestionStatus: 403 },
    { deletedQuestionCount: 0 },
  ])('fails closed when verification or question removal fails: %j', async (options) => {
    const { sb, requests } = harness(options);
    const { recoverQaCameraFixtures } = await import('../../e2e/helpers/qa-camera-cleanup');
    await expect(recoverQaCameraFixtures(sb, organizationId)).rejects.toThrow();
    expect(
      requests.some((r) => r.method === 'DELETE' && r.url.pathname === '/rest/v1/cameras'),
    ).toBe(false);
  });
});
