import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inferenceReviewSourceFilter } from '@/lib/agent/result-routing';
import { evidenceRetentionCutoffIso } from '@/lib/cameras/event-visibility';
import {
  loadCountedCameraRooms,
  loadStartingStockPlan,
  StartingStockRpcError,
} from '../starting-stock-load';

const { warn, rpc } = vi.hoisted(() => ({ warn: vi.fn(), rpc: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { warn, error: vi.fn(), info: vi.fn() } }));

const org = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a00';
const cameraId = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a01';
const roomId = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a02';
const shown = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a11';
const routine = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a12';
const pending = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a13';
const event = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a14';
const now = new Date('2026-10-21T15:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

const preflight = {
  camera_id: cameraId,
  camera_status: 'active',
  helper_linked: true,
  room: { id: roomId, name: 'Pantry', countable: true },
  area_drawn: true,
  item_count: 2,
  item_limit: 500,
  room_cameras: [],
  waiting_total: 4,
  waiting: [
    {
      kind: 'inference_result',
      id: shown,
      status: 'needs_review',
      created_at: minutesAgo(30),
      camera_id: cameraId,
    },
    {
      kind: 'inference_result',
      id: routine,
      status: 'needs_review',
      created_at: minutesAgo(40),
      camera_id: cameraId,
    },
    {
      kind: 'inference_result',
      id: pending,
      status: 'pending',
      created_at: minutesAgo(2),
      camera_id: cameraId,
    },
    {
      kind: 'camera_event',
      id: event,
      status: 'needs_review',
      created_at: minutesAgo(50),
      camera_id: cameraId,
    },
  ],
  last_confirmed_at: null,
  auto_apply_policy_bound: false,
  server_now: now.toISOString(),
};

interface Call {
  method: string;
  args: unknown[];
}
let rpcResult: { data: unknown; error: { message: string; code?: string } | null };
let readResult: { data: unknown[] | null; error: { message: string; code: string } | null };
let calls: Call[];
let tables: string[];

function client(): SupabaseClient<Database> {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in', 'or']) {
    builder[method] = (...args: unknown[]) => {
      calls.push({ method, args });
      return builder;
    };
  }
  builder.then = (resolve: (value: unknown) => unknown) => resolve(readResult);
  return {
    rpc,
    from: (table: string) => {
      tables.push(table);
      return builder;
    },
  } as unknown as SupabaseClient<Database>;
}

beforeEach(() => {
  warn.mockReset();
  rpc.mockReset();
  rpc.mockImplementation(() => Promise.resolve(rpcResult));
  calls = [];
  tables = [];
  rpcResult = { data: preflight, error: null };
  readResult = {
    data: [
      { id: shown, summary: { contract: 'text-v1', event_type: 'take' }, pending_deltas: [] },
      {
        id: routine,
        summary: { contract: 'text-v1', event_type: 'no_change' },
        pending_deltas: [],
      },
    ],
    error: null,
  };
});

describe('loadStartingStockPlan', () => {
  it('reads the preflight on the session client and classifies readings with the queue filters', async () => {
    const sb = client();
    const plan = await loadStartingStockPlan(sb, org, cameraId, now);

    expect(rpc).toHaveBeenCalledWith('camera_stock_count_preflight', { p_camera: cameraId });
    expect(tables).toEqual(['inference_results']);
    expect(calls).toEqual([
      { method: 'select', args: ['id, summary, pending_deltas'] },
      { method: 'eq', args: ['organization_id', org] },
      { method: 'in', args: ['id', [shown, routine]] },
      { method: 'eq', args: ['status', 'needs_review'] },
      {
        method: 'or',
        args: [inferenceReviewSourceFilter(evidenceRetentionCutoffIso(now.getTime()))],
      },
    ]);
    expect(plan.state).toBe('needs_discard');
    expect(plan.waiting.rows.map((row) => [row.id, row.kind])).toEqual([
      [shown, 'in_review_list'],
      [routine, 'older'],
      [pending, 'processing'],
      [event, 'older'],
    ]);
  });

  it('treats every waiting reading as an older one when the classification read fails', async () => {
    readResult = { data: null, error: { message: 'timeout', code: '57014' } };
    const plan = await loadStartingStockPlan(client(), org, cameraId, now);
    expect(plan.state).toBe('needs_discard');
    expect(plan.waiting.inReviewList).toBe(0);
    expect(plan.waiting.older).toBe(3);
    expect(warn).toHaveBeenCalledWith('starting stock waiting readings not classified', {
      camera_id: cameraId,
      code: '57014',
    });
  });

  it('skips the classification read when nothing waits in the review list', async () => {
    rpcResult = { data: { ...preflight, waiting_total: 0, waiting: [] }, error: null };
    const plan = await loadStartingStockPlan(client(), org, cameraId, now);
    expect(plan.state).toBe('ready');
    expect(tables).toEqual([]);
  });

  it('throws the database refusal so the route can word it', async () => {
    rpcResult = { data: null, error: { message: 'not found: camera' } };
    const failure = loadStartingStockPlan(client(), org, cameraId, now);
    await expect(failure).rejects.toBeInstanceOf(StartingStockRpcError);
    await expect(failure).rejects.toThrow('not found: camera');
  });
});

describe('loadCountedCameraRooms', () => {
  function client(result: { data: { room_id: string }[] | null; error: { code: string } | null }) {
    const calls: unknown[][] = [];
    const query = {
      select: (...args: unknown[]) => (calls.push(['select', ...args]), query),
      eq: (...args: unknown[]) => (calls.push(['eq', ...args]), query),
      not: (...args: unknown[]) => (calls.push(['not', ...args]), Promise.resolve(result)),
    };
    const sb = {
      from: (table: string) => (calls.push(['from', table]), query),
    } as unknown as SupabaseClient<Database>;
    return { sb, calls };
  }

  it('lists the rooms whose starting stock was confirmed', async () => {
    const { sb, calls } = client({ data: [{ room_id: roomId }], error: null });
    await expect(loadCountedCameraRooms(sb, org)).resolves.toEqual([roomId]);
    expect(calls).toEqual([
      ['from', 'camera_stock_state'],
      ['select', 'room_id'],
      ['eq', 'organization_id', org],
      ['not', 'capture_epoch', 'is', null],
    ]);
  });

  it('is null, never a failed page, when the read fails', async () => {
    const { sb } = client({ data: null, error: { code: '42P01' } });
    await expect(loadCountedCameraRooms(sb, org)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith('counted camera rooms unavailable', {
      organization_id: org,
      code: '42P01',
    });
  });
});
