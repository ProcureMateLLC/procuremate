import { createClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types/database.types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { announceNewReviewCards, runResultGate } from '../result-gate';

const { loadPendingInferenceCount, notifyOrgNeedsReview, alertNewReviewCard, warn } = vi.hoisted(
  () => ({
    loadPendingInferenceCount: vi.fn(),
    notifyOrgNeedsReview: vi.fn(),
    alertNewReviewCard: vi.fn(),
    warn: vi.fn(),
  }),
);

vi.mock('@/lib/review/count', () => ({ loadPendingInferenceCount }));
vi.mock('@/lib/push/dispatch', () => ({ notifyOrgNeedsReview }));
vi.mock('@/lib/notifications/review-alert', () => ({ alertNewReviewCard }));
vi.mock('@/lib/logger', () => ({ logger: { warn } }));

function clientWithReplies(
  options: {
    gateError?: string;
    readError?: string;
    row?: { status: string; summary: Json | null } | null;
  } = {},
) {
  const calls: { url: URL; method: string; body: string }[] = [];
  const sb = createClient<Database>('https://result-gate.invalid', 'synthetic-test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        calls.push({ url, method: request.method, body: await request.text() });
        const isGate = url.pathname.endsWith('/rpc/apply_inference_result');
        const error = isGate ? options.gateError : options.readError;
        if (error) {
          return new Response(JSON.stringify({ code: 'XX000', message: error }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (isGate) return new Response(null, { status: 204 });
        return new Response(JSON.stringify(options.row ? [options.row] : []), {
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  });
  return { sb, calls };
}

beforeEach(() => {
  vi.clearAllMocks();
  loadPendingInferenceCount.mockResolvedValue(3);
  notifyOrgNeedsReview.mockResolvedValue(undefined);
  alertNewReviewCard.mockResolvedValue(undefined);
});

describe('runResultGate', () => {
  it.each(['needs_review', 'approved'])(
    'returns the stored %s status and receipt',
    async (status) => {
      const summary = { receipt: { stored: true } };
      const { sb, calls } = clientWithReplies({ row: { status, summary } });

      expect(await runResultGate(sb, 'result-1')).toEqual({ ok: true, status, summary });
      expect(calls).toHaveLength(2);
      expect(calls[0]!.method).toBe('POST');
      expect(calls[0]!.url.pathname).toBe('/rest/v1/rpc/apply_inference_result');
      expect(JSON.parse(calls[0]!.body) as unknown).toEqual({ p_result: 'result-1' });
      expect(calls[1]!.method).toBe('GET');
      expect(calls[1]!.url.searchParams.get('select')).toBe('status,summary');
      expect(calls[1]!.url.searchParams.get('id')).toBe('eq.result-1');
    },
  );

  it('returns a gate error without reading a status or announcing a card', async () => {
    const { sb, calls } = clientWithReplies({ gateError: 'gate unavailable' });

    expect(await runResultGate(sb, 'result-1')).toMatchObject({
      ok: false,
      error: { code: 'XX000', message: 'gate unavailable' },
    });
    expect(calls).toHaveLength(1);
    expect(loadPendingInferenceCount).not.toHaveBeenCalled();
    expect(notifyOrgNeedsReview).not.toHaveBeenCalled();
  });

  it('preserves a completed gate when the status read fails, with null receipt state', async () => {
    const { sb } = clientWithReplies({ readError: 'status unavailable' });

    expect(await runResultGate(sb, 'result-1')).toEqual({
      ok: true,
      status: null,
      summary: null,
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith('agent result: post-gate status read failed', {
      result_id: 'result-1',
      error: 'status unavailable',
    });
  });

  it('returns null receipt state when the gated row is absent', async () => {
    const { sb } = clientWithReplies();

    expect(await runResultGate(sb, 'result-1')).toEqual({
      ok: true,
      status: null,
      summary: null,
    });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('announceNewReviewCards', () => {
  const input = { organizationId: 'org-1', resultIds: ['result-1', 'result-2', 'result-3'] };

  it('reads once, pushes once and schedules one alert per result with the shared count', async () => {
    const { sb } = clientWithReplies();
    const tasks: (() => Promise<void>)[] = [];

    await announceNewReviewCards(sb, input, (task) => tasks.push(task));

    expect(loadPendingInferenceCount).toHaveBeenCalledExactlyOnceWith(sb, 'org-1');
    expect(notifyOrgNeedsReview).toHaveBeenCalledExactlyOnceWith('org-1', 3);
    expect(tasks).toHaveLength(3);
    expect(alertNewReviewCard).not.toHaveBeenCalled();
    await Promise.all(tasks.map((task) => task()));
    expect(alertNewReviewCard).toHaveBeenCalledTimes(3);
    for (const resultId of input.resultIds) {
      expect(alertNewReviewCard).toHaveBeenCalledWith(sb, {
        organizationId: 'org-1',
        resultId,
        cardCount: 3,
      });
    }
  });

  it('swallows a push failure and still schedules all alerts with the known count', async () => {
    const { sb } = clientWithReplies();
    const tasks: (() => Promise<void>)[] = [];
    notifyOrgNeedsReview.mockRejectedValue(new Error('push unavailable'));

    await expect(
      announceNewReviewCards(sb, input, (task) => tasks.push(task)),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith('needs-review push dispatch failed', {
      organization_id: 'org-1',
      result_ids: input.resultIds,
      error: 'push unavailable',
    });
    expect(tasks).toHaveLength(3);
    await Promise.all(tasks.map((task) => task()));
    expect(alertNewReviewCard.mock.calls.map((call: unknown[]) => call[1])).toEqual(
      input.resultIds.map((resultId) => ({ organizationId: 'org-1', resultId, cardCount: 3 })),
    );
  });

  it('lets each alert count for itself if the one count read failed', async () => {
    const { sb } = clientWithReplies();
    const tasks: (() => Promise<void>)[] = [];
    loadPendingInferenceCount.mockRejectedValue(new Error('count unavailable'));

    await announceNewReviewCards(sb, input, (task) => tasks.push(task));

    expect(loadPendingInferenceCount).toHaveBeenCalledTimes(1);
    expect(notifyOrgNeedsReview).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(3);
    await Promise.all(tasks.map((task) => task()));
    expect(alertNewReviewCard.mock.calls.map((call: unknown[]) => call[1])).toEqual(
      input.resultIds.map((resultId) => ({ organizationId: 'org-1', resultId })),
    );
  });

  it('logs a scheduling failure and continues scheduling the remaining cards', async () => {
    const { sb } = clientWithReplies();
    const schedule = vi.fn<(_: () => Promise<void>) => void>();
    schedule.mockImplementationOnce(() => {
      throw new Error('request scope closed');
    });

    await expect(announceNewReviewCards(sb, input, schedule)).resolves.toBeUndefined();

    expect(schedule).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledExactlyOnceWith('needs-review alert not scheduled', {
      organization_id: 'org-1',
      result_id: 'result-1',
      error: 'request scope closed',
    });
  });

  it('does not push a zero count but still schedules the card alert', async () => {
    const { sb } = clientWithReplies();
    const tasks: (() => Promise<void>)[] = [];
    loadPendingInferenceCount.mockResolvedValue(0);

    await announceNewReviewCards(sb, { organizationId: 'org-1', resultIds: ['result-1'] }, (task) =>
      tasks.push(task),
    );

    expect(notifyOrgNeedsReview).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(1);
    await tasks[0]!();
    expect(alertNewReviewCard).toHaveBeenCalledExactlyOnceWith(sb, {
      organizationId: 'org-1',
      resultId: 'result-1',
      cardCount: 0,
    });
  });
});
