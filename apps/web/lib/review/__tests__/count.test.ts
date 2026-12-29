import { describe, expect, it, vi } from 'vitest';
import { loadPendingInferenceCount, loadReviewQueueCount } from '../count';
import { inferenceReviewSourceFilter } from '@/lib/agent/result-routing';

describe('text-only review retention and counts', () => {
  it('places the image cutoff only in the image branch of the database predicate', () => {
    expect(inferenceReviewSourceFilter('2026-08-23T00:00:00.000Z')).toBe(
      'summary->>contract.in.(text-v1,semantic-v1),and(thumbnail_path.not.is.null,created_at.gte.2026-08-23T00:00:00.000Z)',
    );
  });
  it('counts the same actionable content with tenant, dismissal, ordering and read bounds', async () => {
    const result = {
      data: [
        {
          summary: { contract: 'semantic-v1', review_reason: 'starting_stock_unknown' },
          pending_deltas: [],
        },
        {
          summary: { contract: 'text-v1', event_type: 'unresolved_activity' },
          pending_deltas: [{ quantity: 0 }],
        },
        { summary: { event_type: 'no_change' }, pending_deltas: [] },
      ],
      error: null,
    };
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      or: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue(result),
    };
    const sb = { from: vi.fn().mockReturnValue(query) };
    expect(await loadPendingInferenceCount(sb as never, 'org')).toBe(2);
    expect(query.eq).toHaveBeenCalledWith('organization_id', 'org');
    expect(query.eq).toHaveBeenCalledWith('status', 'needs_review');
    expect(query.order.mock.calls).toEqual([
      ['captured_at', { ascending: true }],
      ['id', { ascending: true }],
    ]);
    expect(query.limit).toHaveBeenCalledWith(1000);
    expect(query.or).toHaveBeenCalledWith(
      expect.stringContaining('summary->>contract.in.(text-v1,semantic-v1),and('),
    );
    query.limit.mockResolvedValueOnce({
      data: null,
      error: { message: 'read unavailable' },
    });
    await expect(loadPendingInferenceCount(sb as never, 'org')).rejects.toThrow('read unavailable');
  });
});

describe('loadReviewQueueCount', () => {
  function makeSb(photo: { count: number | null; error: { message: string } | null }) {
    const inference = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      or: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({
        data: [
          {
            summary: { contract: 'text-v1', event_type: 'unresolved_activity' },
            pending_deltas: [],
          },
          { summary: { event_type: 'no_change' }, pending_deltas: [] },
        ],
        error: null,
      }),
    };
    const photos: Record<string, unknown> = {
      select: vi.fn(() => photos),
      eq: vi.fn(() => photos),
      not: vi.fn(() => photos),
      gte: vi.fn(() => photos),
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: null, ...photo }).then(resolve),
    };
    const sb = {
      from: vi.fn((table: string) => (table === 'camera_events' ? photos : inference)),
    };
    return { sb, photos };
  }

  it('counts camera cards and waiting camera photos, as the queue page shows both', async () => {
    const { sb, photos } = makeSb({ count: 2, error: null });
    expect(await loadReviewQueueCount(sb as never, 'org')).toBe(3);
    expect(photos.select).toHaveBeenCalledWith('id', { count: 'exact', head: true });
    expect(photos.eq).toHaveBeenCalledWith('organization_id', 'org');
    expect(photos.eq).toHaveBeenCalledWith('status', 'needs_review');
    expect(photos.not).toHaveBeenCalledWith('snapshot_url', 'is', null);
    expect(photos.gte).toHaveBeenCalledWith('created_at', expect.any(String));
  });

  it('adds the photos to a card count the caller just read, without reading the cards again', async () => {
    const { sb } = makeSb({ count: 2, error: null });
    expect(await loadReviewQueueCount(sb as never, 'org', 4)).toBe(6);
    expect(sb.from).toHaveBeenCalledTimes(1);
    expect(sb.from).toHaveBeenCalledWith('camera_events');
  });

  it('fails loudly instead of under-counting when the photo read fails', async () => {
    const { sb } = makeSb({ count: null, error: { message: 'photos unavailable' } });
    await expect(loadReviewQueueCount(sb as never, 'org')).rejects.toThrow('photos unavailable');
  });
});
