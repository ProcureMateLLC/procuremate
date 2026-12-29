import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const rpcMock = vi.fn();
const requireUnlockedWorkspaceMock = vi.hoisted(() => vi.fn());
const scheduleRefreshMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/notifications/review-alert', () => ({
  scheduleReviewNoticeRefresh: scheduleRefreshMock,
}));
// The approve seam first reads the reading's time and the picked items' (to
// refuse a change on an item added after it); nothing here was added after.
const readNode = {
  select: () => readNode,
  eq: () => readNode,
  in: () => Promise.resolve({ data: [], error: null }),
  maybeSingle: () => Promise.resolve({ data: null, error: null }),
};
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock, from: () => readNode }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => Promise.resolve({ userId: 'u-1', organizationId: 'o-1' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: requireUnlockedWorkspaceMock,
}));

import { POST } from '../[id]/review/route';

const ITEM = '11111111-1111-4111-8111-111111111111';
// A real uuid: p_result is a uuid column and the route now rejects anything else
// with a 404 rather than letting Postgres raise 22P02 into a 500.
const RESULT = '22222222-2222-4222-8222-222222222222';

function post(body: unknown, id: string = RESULT, origin?: string) {
  const req = new Request(`http://test/api/inference-results/${id}/review`, {
    method: 'POST',
    headers: { host: 'test', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });
  return POST(req as unknown as NextRequest, { params: Promise.resolve({ id }) });
}

function postChunked(chunks: string[], id: string = RESULT) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const req = new Request(`http://test/api/inference-results/${id}/review`, {
    method: 'POST',
    headers: { host: 'test' },
    body: stream,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
  return POST(req as unknown as NextRequest, { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  rpcMock.mockReset();
  requireUnlockedWorkspaceMock.mockReset().mockResolvedValue(null);
  scheduleRefreshMock.mockReset();
});

describe('POST /api/inference-results/[id]/review', () => {
  it.each([
    { action: 'reject' },
    {
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: ITEM, quantity: -1 }],
    },
  ])('refuses $action in a locked workspace before any decision write', async (body) => {
    requireUnlockedWorkspaceMock.mockResolvedValueOnce(new Response(null, { status: 402 }));

    const res = await post(body);

    expect(res.status).toBe(402);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects a cross-origin mutation before authentication or RPC work', async () => {
    const res = await post({ action: 'reject' }, RESULT, 'https://evil.example');
    expect(res.status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('rejects via reject_inference_result', async () => {
    rpcMock.mockResolvedValueOnce({ error: null });
    const res = await post({ action: 'reject' });
    expect(rpcMock).toHaveBeenCalledWith('reject_inference_result', { p_result: RESULT });
    expect(res.status).toBe(200);
  });

  it('rejects the unsafe whole-result approve shortcut', async () => {
    const res = await post({ action: 'approve' });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });

  it('413s an oversized chunked body before parsing or RPC work', async () => {
    const res = await postChunked(['{"action":"reject","padding":"', 'x'.repeat(70_000), '"}']);
    expect(res.status).toBe(413);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('approves reviewer-chosen items via approve_inference_result_items', async () => {
    rpcMock.mockResolvedValueOnce({ error: null });
    const res = await post({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: ITEM, quantity: -3 }],
    });
    expect(rpcMock).toHaveBeenCalledWith('approve_inference_result_items', {
      p_result: RESULT,
      p_items: [{ source_index: 0, inventory_item_id: ITEM, quantity: -3 }],
    });
    expect(res.status).toBe(200);
  });

  it('accepts a reviewer-added missed item with a null source index', async () => {
    rpcMock.mockResolvedValueOnce({ error: null });
    const res = await post({
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: ITEM, quantity: 2 }],
    });
    expect(rpcMock).toHaveBeenCalledWith('approve_inference_result_items', {
      p_result: RESULT,
      p_items: [{ source_index: null, inventory_item_id: ITEM, quantity: 2 }],
    });
    expect(res.status).toBe(200);
  });

  it('422s an unknown action rather than guessing', async () => {
    const res = await post({ action: 'destroy' });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });

  it('422s a zero quantity, which could never move stock', async () => {
    const res = await post({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: ITEM, quantity: 0 }],
    });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });

  it('422s an approval item without its immutable source index', async () => {
    const res = await post({
      action: 'approve_items',
      items: [{ inventory_item_id: ITEM, quantity: 1 }],
    });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });

  it('422s an implausibly large quantity before it reaches the database', async () => {
    const res = await post({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: ITEM, quantity: 1_000_001 }],
    });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });

  it('422s a non-uuid item id before it reaches the database', async () => {
    const res = await post({
      action: 'approve_items',
      items: [{ inventory_item_id: 'not-a-uuid', quantity: 1 }],
    });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(422);
  });

  it('maps a missing capability to 403, not 500', async () => {
    rpcMock.mockResolvedValueOnce({ error: { message: 'forbidden: capability' } });
    const res = await post({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: ITEM, quantity: 1 }],
    });
    expect(res.status).toBe(403);
  });

  it('maps an already-reviewed row to 409 so the client refreshes', async () => {
    // The LIVE message since 20260722123100. The old combined 0092 string this
    // previously asserted is no longer raised by anything, so the test passed
    // while proving nothing about production behaviour.
    rpcMock.mockResolvedValueOnce({
      error: { message: 'conflict: result not awaiting review' },
    });
    const res = await post({ action: 'reject' });
    expect(res.status).toBe(409);
  });

  // The reject branch runs through lib/review/decide — the seam the handheld
  // and Argus's dismiss-camera-review also call — so its refusals arrive named
  // rather than as raw RPC messages. These two pin that the route still maps
  // them to the same statuses the hand-rolled matcher produced.
  it('answers a missing or foreign reject as already reviewed under WS5-D7', async () => {
    rpcMock.mockResolvedValueOnce({ error: { message: 'forbidden: result not in org' } });
    const res = await post({ action: 'reject' });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'already_reviewed' } });
  });

  it('still 500s an unexpected database error on the reject path', async () => {
    rpcMock.mockResolvedValueOnce({ error: { message: 'deadlock detected' } });
    const res = await post({ action: 'reject' });
    expect(res.status).toBe(500);
  });

  it('answers a missing or foreign approve as already reviewed under WS5-D7', async () => {
    // WS5-D7 supersedes 20260722123100 for this exact refusal only.
    rpcMock.mockResolvedValueOnce({ error: { message: 'forbidden: result not in org' } });
    const res = await post({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: ITEM, quantity: 1 }],
    });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'already_reviewed' } });
  });

  it('404s a non-uuid id instead of letting Postgres 22P02 become a 500', async () => {
    const res = await post(
      {
        action: 'approve_items',
        items: [{ source_index: 0, inventory_item_id: ITEM, quantity: 1 }],
      },
      'not-a-uuid',
    );
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toBe(404);
  });

  it('still 500s an unexpected database error', async () => {
    rpcMock.mockResolvedValueOnce({ error: { message: 'deadlock detected' } });
    const res = await post({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: ITEM, quantity: 1 }],
    });
    expect(res.status).toBe(500);
  });
});

describe('the review notice after a decision', () => {
  it.each([
    { action: 'reject' },
    {
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: ITEM, quantity: -1 }],
    },
  ])('is refreshed once for the session organization after $action', async (body) => {
    rpcMock.mockResolvedValueOnce({ error: null });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(scheduleRefreshMock).toHaveBeenCalledExactlyOnceWith('o-1');
  });

  it('is left alone when the card was already answered', async () => {
    rpcMock.mockResolvedValueOnce({ error: { message: 'conflict: result not awaiting review' } });
    const res = await post({ action: 'reject' });
    expect(res.status).toBe(409);
    expect(scheduleRefreshMock).not.toHaveBeenCalled();
  });

  it('is left alone when the body is refused', async () => {
    const res = await post({ action: 'approve' });
    expect(res.status).toBe(422);
    expect(scheduleRefreshMock).not.toHaveBeenCalled();
  });
});
