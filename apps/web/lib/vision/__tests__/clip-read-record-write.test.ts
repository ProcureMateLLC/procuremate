import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  service: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), alert: vi.fn() },
}));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  after: mocks.after,
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: mocks.service }));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { recordClipRead, scheduleClipReadRecord } from '../clip-read-record-write';
import type { ClipReadRecord } from '../clip-read-record';

const ROW: ClipReadRecord = {
  organization_id: '00000000-0000-4000-8000-000000000001',
  camera_id: '11111111-1111-4111-a111-111111111111',
  captured_at: '2026-10-22T14:00:00.000Z',
  contract: 'none',
  model: 'gemini-3.8-flash-001',
  reasoning_effort: 'low',
  max_tokens: 8192,
  outcome: 'read',
  frames: 2,
  clip_span_ms: 250,
  max_frame_gap_ms: 250,
  thinking_tokens: 816,
};

let requests: { url: URL; method: string; body: unknown }[];
let respond: () => Response | Promise<Response>;

function client() {
  return createClient<Database>('https://database.test', 'synthetic-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push({
          url: new URL(request.url),
          method: request.method,
          body: JSON.parse(await request.text()) as unknown,
        });
        return respond();
      },
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.after.mockReset();
  mocks.service.mockReset();
  requests = [];
  respond = () => new Response(null, { status: 201 });
});

describe('recordClipRead', () => {
  it('inserts exactly the built row into camera_clip_reads', async () => {
    await recordClipRead(client(), ROW);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.url.pathname).toBe('/rest/v1/camera_clip_reads');
    expect(requests[0]!.body).toEqual(ROW);
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('logs an insert error by its code and never throws', async () => {
    respond = () =>
      Response.json(
        {
          code: '23514',
          message: 'violates check constraint',
          details: 'Failing row contains (…)',
        },
        { status: 400 },
      );
    await expect(recordClipRead(client(), ROW)).resolves.toBeUndefined();
    expect(mocks.logger.error).toHaveBeenCalledExactlyOnceWith('camera clip read not recorded', {
      subsystem: 'web:vision',
      organization_id: ROW.organization_id,
      camera_id: ROW.camera_id,
      code: '23514',
    });
  });

  it('logs a failed request and never throws', async () => {
    respond = () => {
      throw new TypeError('fetch failed');
    };
    await expect(recordClipRead(client(), ROW)).resolves.toBeUndefined();
    expect(mocks.logger.error).toHaveBeenCalledExactlyOnceWith(
      'camera clip read not recorded',
      expect.objectContaining({ code: expect.any(String) as unknown }),
    );
  });
});

describe('scheduleClipReadRecord', () => {
  it('writes after the response with a service-role client', async () => {
    mocks.service.mockReturnValue(client());
    scheduleClipReadRecord(ROW);
    expect(mocks.after).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(0);
    await (mocks.after.mock.calls[0]![0] as () => Promise<void>)();
    expect(mocks.service).toHaveBeenCalledOnce();
    expect(requests.map((r) => r.url.pathname)).toEqual(['/rest/v1/camera_clip_reads']);
  });

  it('schedules nothing for a read that left no row', () => {
    scheduleClipReadRecord(null);
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it('logs and swallows a scheduling failure outside a request', () => {
    mocks.after.mockImplementation(() => {
      throw new Error('`after` was called outside a request scope');
    });
    expect(() => scheduleClipReadRecord(ROW)).not.toThrow();
    expect(mocks.logger.error).toHaveBeenCalledExactlyOnceWith('camera clip read not recorded', {
      subsystem: 'web:vision',
      organization_id: ROW.organization_id,
      camera_id: ROW.camera_id,
      code: 'not_scheduled',
    });
  });

  it('logs a client that cannot be created and never rejects the task', async () => {
    mocks.service.mockImplementation(() => {
      throw new Error('supabaseUrl is required.');
    });
    scheduleClipReadRecord(ROW);
    await expect((mocks.after.mock.calls[0]![0] as () => Promise<void>)()).resolves.toBeUndefined();
    expect(mocks.logger.error).toHaveBeenCalledExactlyOnceWith(
      'camera clip read not recorded',
      expect.objectContaining({ code: 'client_unavailable' }),
    );
  });
});
