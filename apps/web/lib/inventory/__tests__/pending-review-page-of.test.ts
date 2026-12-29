import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const { logger } = await import('@/lib/logger');

import { PENDING_INFERENCE_READ_LIMIT } from '@/lib/agent/result-routing';
import { PENDING_INFERENCE_PAGE_SIZE, getPendingInferenceReviewPageOf } from '../reads';

type Call = [string, ...unknown[]];

/** The queue's read: records its calls and answers rows (or an error). */
function client(answer: { data?: unknown[]; error?: { message: string } }) {
  const calls: Call[] = [];
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'or', 'order', 'limit']) {
    builder[method] = (...args: unknown[]) => {
      calls.push([method, ...args]);
      return builder;
    };
  }
  builder.then = (resolve: (value: unknown) => unknown) =>
    resolve({ data: answer.data ?? null, error: answer.error ?? null });
  const sb = { from: () => builder } as unknown as Parameters<
    typeof getPendingInferenceReviewPageOf
  >[0];
  return { sb, calls };
}

/** A text-contract question, which the queue shows. */
function waiting(id: string) {
  return {
    id,
    summary: { contract: 'text-v1', event_type: 'product_change' },
    pending_deltas: [{ source_index: 0, class_name: 'Soap', quantity: -1 }],
  };
}

/** A routine no-change check the queue filters out (it never takes a slot). */
function routine(id: string) {
  return { id, summary: { event_type: 'no_change' }, pending_deltas: [] };
}

beforeEach(() => vi.mocked(logger.warn).mockClear());

describe('getPendingInferenceReviewPageOf', () => {
  it('finds the page a reading is on, over the queue’s own order and filters', async () => {
    const rows = [
      routine('noise-1'),
      ...Array.from({ length: PENDING_INFERENCE_PAGE_SIZE + 2 }, (_, n) => waiting(`q-${n}`)),
    ];
    const { sb, calls } = client({ data: rows });
    expect(await getPendingInferenceReviewPageOf(sb, 'org-1', 'q-0')).toEqual({ page: 1 });
    // The routine check takes no slot: the tenth question is still on page 1.
    expect(
      await getPendingInferenceReviewPageOf(sb, 'org-1', `q-${PENDING_INFERENCE_PAGE_SIZE - 1}`),
    ).toEqual({ page: 1 });
    expect(
      await getPendingInferenceReviewPageOf(sb, 'org-1', `q-${PENDING_INFERENCE_PAGE_SIZE}`),
    ).toEqual({ page: 2 });
    expect(calls).toContainEqual(['eq', 'organization_id', 'org-1']);
    expect(calls).toContainEqual(['eq', 'status', 'needs_review']);
    expect(calls).toContainEqual(['order', 'captured_at', { ascending: true }]);
  });

  it('says not waiting only when the whole backlog was read without it', async () => {
    expect(
      await getPendingInferenceReviewPageOf(client({ data: [waiting('a')] }).sb, 'org-1', 'b'),
    ).toBe('not_waiting');
    // A full read may have stopped short of it: it may still be waiting further back.
    const full = Array.from({ length: PENDING_INFERENCE_READ_LIMIT }, (_, n) => waiting(`q-${n}`));
    expect(await getPendingInferenceReviewPageOf(client({ data: full }).sb, 'org-1', 'b')).toBe(
      'unknown',
    );
  });

  it('answers unknown when the read fails, and logs it', async () => {
    expect(
      await getPendingInferenceReviewPageOf(
        client({ error: { message: 'boom' } }).sb,
        'org-1',
        'a',
      ),
    ).toBe('unknown');
    expect(logger.warn).toHaveBeenCalledWith(
      'review page of a reading unread; opening no card in its place',
      expect.objectContaining({ orgId: 'org-1', error: 'boom' }),
    );
  });
});
