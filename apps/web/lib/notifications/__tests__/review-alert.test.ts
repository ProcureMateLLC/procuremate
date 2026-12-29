import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as NextServer from 'next/server';

const { refreshMock, lowStockMock, countMock, loggerWarnMock, afterMock, serviceClientMock } =
  vi.hoisted(() => ({
    refreshMock: vi.fn(),
    lowStockMock: vi.fn(),
    countMock: vi.fn(),
    loggerWarnMock: vi.fn(),
    afterMock: vi.fn(),
    serviceClientMock: vi.fn(),
  }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof NextServer>()),
  after: afterMock,
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: serviceClientMock }));
vi.mock('@/lib/notifications/write', () => ({
  refreshReviewQueueNotice: refreshMock,
  refreshLowStockNotice: lowStockMock,
}));
vi.mock('@/lib/review/count', () => ({ loadReviewQueueCount: countMock }));
vi.mock('@/lib/logger', () => ({
  logger: { warn: loggerWarnMock, error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  alertNewReviewCard,
  refreshReviewNoticeAfterDecision,
  scheduleReviewNoticeRefresh,
} from '@/lib/notifications/review-alert';

const ORG = 'org-1';
const RESULT_ID = '0f0e0d0c-0b0a-4908-8706-050403020100';
const ROOM_ID = 'room-1';

type Row = Record<string, unknown>;

/** Single-row reads only: `.eq(...)` filters, then `maybeSingle()`. */
function makeSb(tables: Record<string, Row[]>, opts: { failOn?: string } = {}) {
  const reads: { table: string; filters: Record<string, unknown> }[] = [];
  return {
    reads,
    sb: {
      from(table: string) {
        const filters: Record<string, unknown> = {};
        const builder = {
          select: () => builder,
          eq: (col: string, val: unknown) => ((filters[col] = val), builder),
          maybeSingle: () => {
            reads.push({ table, filters });
            if (opts.failOn === table) {
              return Promise.resolve({ data: null, error: { message: `${table} unavailable` } });
            }
            const row = (tables[table] ?? []).find((candidate) =>
              Object.entries(filters).every(([col, val]) => candidate[col] === val),
            );
            return Promise.resolve({ data: row ?? null, error: null });
          },
        };
        return builder;
      },
    } as never,
  };
}

function reading(overrides: Row = {}): Row {
  return {
    id: RESULT_ID,
    organization_id: ORG,
    status: 'needs_review',
    camera_id: 'camera-1',
    source_room_id: ROOM_ID,
    captured_at: '2026-10-12T11:59:00.000Z',
    created_at: '2026-10-12T11:59:01.000Z',
    thumbnail_url: null,
    thumbnail_path: null,
    summary: {
      contract: 'semantic-v1',
      event_type: 'product_change',
      catalog_selection: { status: 'not_on_list' },
      semantic: {
        product: { brand: '', name: 'Paper towels', variant: '', size: '', package_type: 'roll' },
      },
      review: { item_name: 'Paper towels', quantity: 1, direction: 'added' },
    },
    pending_deltas: [{ class_name: 'Paper towels', quantity: 1, confidence: 0 }],
    ...overrides,
  };
}

function tables(overrides: { reading?: Row; org?: Row } = {}): Record<string, Row[]> {
  return {
    organizations: [{ id: ORG, notify_review_queue: null, deleted_at: null, ...overrides.org }],
    inference_results: [overrides.reading ?? reading()],
    rooms: [{ id: ROOM_ID, organization_id: ORG, name: 'Supply room' }],
  };
}

beforeEach(() => {
  refreshMock.mockReset().mockResolvedValue(undefined);
  countMock.mockReset().mockResolvedValue(1);
  loggerWarnMock.mockReset();
  afterMock.mockReset();
  serviceClientMock.mockReset();
});

describe('alertNewReviewCard', () => {
  it('refreshes the org notice with the queue count and the card in plain words', async () => {
    const { sb } = makeSb(tables());
    await alertNewReviewCard(sb, { organizationId: ORG, resultId: RESULT_ID });
    expect(countMock).toHaveBeenCalledWith(sb, ORG, undefined);
    expect(refreshMock).toHaveBeenCalledWith(sb, ORG, {
      count: 1,
      card: { resultId: RESULT_ID, title: 'New item on the shelf in Supply room' },
    });
  });

  it('counts the queue on the card count the ingest already read, not on a second read', async () => {
    countMock.mockResolvedValue(5);
    const { sb } = makeSb(tables());
    await alertNewReviewCard(sb, { organizationId: ORG, resultId: RESULT_ID, cardCount: 4 });
    expect(countMock).toHaveBeenCalledTimes(1);
    expect(countMock).toHaveBeenCalledWith(sb, ORG, 4);
    expect(refreshMock).toHaveBeenCalledWith(sb, ORG, expect.objectContaining({ count: 5 }));
  });

  it('reads the card and its room inside the tenant', async () => {
    const { sb, reads } = makeSb(tables());
    await alertNewReviewCard(sb, { organizationId: ORG, resultId: RESULT_ID });
    expect(reads).toEqual(
      expect.arrayContaining([
        { table: 'inference_results', filters: { id: RESULT_ID, organization_id: ORG } },
        { table: 'rooms', filters: { id: ROOM_ID, organization_id: ORG } },
      ]),
    );
  });

  it('never counts the new card out, even if the count read lags behind it', async () => {
    countMock.mockResolvedValue(0);
    const { sb } = makeSb(tables());
    await alertNewReviewCard(sb, { organizationId: ORG, resultId: RESULT_ID });
    expect(refreshMock).toHaveBeenCalledWith(sb, ORG, expect.objectContaining({ count: 1 }));
  });

  it.each([
    ['was decided before the alert ran', { status: 'approved' }],
    ['was discarded', { status: 'rejected' }],
    [
      'is a routine check, not a card',
      {
        summary: { contract: 'text-v1', event_type: 'no_change', display_text: 'No change' },
        pending_deltas: [],
      },
    ],
    [
      'is a rearrangement, not a card',
      {
        summary: { contract: 'text-v1', event_type: 'rearranged' },
        pending_deltas: [],
      },
    ],
  ])('stays silent when the reading %s', async (_label, overrides) => {
    const { sb } = makeSb(tables({ reading: reading(overrides) }));
    await alertNewReviewCard(sb, { organizationId: ORG, resultId: RESULT_ID });
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('stays silent when the reading is not in this organization', async () => {
    const { sb } = makeSb(tables({ reading: reading({ organization_id: 'org-2' }) }));
    await alertNewReviewCard(sb, { organizationId: ORG, resultId: RESULT_ID });
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('respects the organization turning review notices off', async () => {
    const { sb } = makeSb(tables({ org: { notify_review_queue: false } }));
    await alertNewReviewCard(sb, { organizationId: ORG, resultId: RESULT_ID });
    expect(refreshMock).not.toHaveBeenCalled();
    expect(countMock).not.toHaveBeenCalled();
  });

  it('stays silent for a deleted organization', async () => {
    const { sb } = makeSb(tables({ org: { deleted_at: '2026-10-01T00:00:00.000Z' } }));
    await alertNewReviewCard(sb, { organizationId: ORG, resultId: RESULT_ID });
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('logs and swallows a failed read: the ingest it follows is already done', async () => {
    const { sb } = makeSb(tables(), { failOn: 'inference_results' });
    await expect(
      alertNewReviewCard(sb, { organizationId: ORG, resultId: RESULT_ID }),
    ).resolves.toBeUndefined();
    expect(refreshMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalledWith(
      'camera review alert failed',
      expect.objectContaining({ organization_id: ORG, result_id: RESULT_ID }),
    );
  });

  it('swallows a failed count the same way', async () => {
    countMock.mockRejectedValue(new Error('count unavailable'));
    const { sb } = makeSb(tables());
    await expect(
      alertNewReviewCard(sb, { organizationId: ORG, resultId: RESULT_ID }),
    ).resolves.toBeUndefined();
    expect(refreshMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
  });
});

describe('refreshReviewNoticeAfterDecision', () => {
  it('rewrites the notice in decided mode with the queue as it is now', async () => {
    countMock.mockResolvedValue(2);
    const { sb } = makeSb(tables());
    await refreshReviewNoticeAfterDecision(sb, ORG);
    expect(countMock).toHaveBeenCalledWith(sb, ORG);
    expect(refreshMock).toHaveBeenCalledExactlyOnceWith(sb, ORG, { count: 2, mode: 'decided' });
  });

  it('clears the notice without reading the queue when review notices are off', async () => {
    const { sb } = makeSb(tables({ org: { notify_review_queue: false } }));
    await refreshReviewNoticeAfterDecision(sb, ORG);
    expect(countMock).not.toHaveBeenCalled();
    expect(refreshMock).toHaveBeenCalledExactlyOnceWith(sb, ORG, { count: 0, mode: 'decided' });
  });

  it('clears the notice once the last card is answered', async () => {
    countMock.mockResolvedValue(0);
    const { sb } = makeSb(tables());
    await refreshReviewNoticeAfterDecision(sb, ORG);
    expect(refreshMock).toHaveBeenCalledExactlyOnceWith(sb, ORG, { count: 0, mode: 'decided' });
  });

  it('puts the notice back when a card was filed while the empty queue was being cleared', async () => {
    // The first count saw an empty queue; a new card's own alert may have written
    // its row before the clear removed it, so the queue is read once more.
    countMock.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    const { sb } = makeSb(tables());
    await refreshReviewNoticeAfterDecision(sb, ORG);
    expect(refreshMock.mock.calls).toEqual([
      [sb, ORG, { count: 0, mode: 'decided' }],
      [sb, ORG, { count: 1, mode: 'new_card' }],
    ]);
  });

  it('stays silent for a deleted or missing organization', async () => {
    const deleted = makeSb(tables({ org: { deleted_at: '2026-10-01T00:00:00.000Z' } }));
    await refreshReviewNoticeAfterDecision(deleted.sb, ORG);
    const missing = makeSb({ organizations: [] });
    await refreshReviewNoticeAfterDecision(missing.sb, ORG);
    expect(countMock).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('logs and swallows a failed count: the decision it follows is already saved', async () => {
    countMock.mockRejectedValue(new Error('count unavailable'));
    const { sb } = makeSb(tables());
    await expect(refreshReviewNoticeAfterDecision(sb, ORG)).resolves.toBeUndefined();
    expect(refreshMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalledWith(
      'review notice refresh failed',
      expect.objectContaining({ organization_id: ORG, error: 'count unavailable' }),
    );
  });

  it('logs and swallows a failed organization read', async () => {
    const { sb } = makeSb(tables(), { failOn: 'organizations' });
    await expect(refreshReviewNoticeAfterDecision(sb, ORG)).resolves.toBeUndefined();
    expect(refreshMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
  });
});

describe('scheduleReviewNoticeRefresh', () => {
  it('refreshes after the response, with the notification writer’s own client', async () => {
    const { sb } = makeSb(tables());
    serviceClientMock.mockReturnValue(sb);
    countMock.mockResolvedValue(3);

    scheduleReviewNoticeRefresh(ORG);

    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(refreshMock).not.toHaveBeenCalled();
    const task = afterMock.mock.calls[0]?.[0] as () => Promise<void>;
    await task();
    expect(serviceClientMock).toHaveBeenCalledTimes(1);
    expect(refreshMock).toHaveBeenCalledExactlyOnceWith(sb, ORG, { count: 3, mode: 'decided' });
    // A decision can move a count below its target: the low-stock alert follows at once.
    expect(lowStockMock).toHaveBeenCalledExactlyOnceWith(sb, ORG);
  });

  it('never throws when the refresh cannot be scheduled', () => {
    afterMock.mockImplementation(() => {
      throw new Error('`after` was called outside a request scope');
    });
    expect(() => scheduleReviewNoticeRefresh(ORG)).not.toThrow();
    expect(loggerWarnMock).toHaveBeenCalledWith(
      'review notice refresh not scheduled',
      expect.objectContaining({ organization_id: ORG }),
    );
  });
});
