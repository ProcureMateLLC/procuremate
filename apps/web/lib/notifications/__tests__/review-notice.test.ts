import { describe, expect, it } from 'vitest';
import {
  buildPendingInferenceReviews,
  type InferenceResultRow,
  type PendingInferenceReview,
} from '@/lib/inventory/pending-inference';
import {
  REVIEW_ALERT_MIN_INTERVAL_MS,
  describeReviewCard,
  extraReviewNoticeIds,
  isReviewQueueHref,
  planReviewNotice,
  reviewNoticeAudience,
  reviewQueueNoticeContent,
} from '@/lib/notifications/review-notice';

const RESULT_ID = '0f0e0d0c-0b0a-4908-8706-050403020100';

/** A text-contract row as `POST /api/agent/results` files it: no photo. */
function row(overrides: Partial<InferenceResultRow> = {}): InferenceResultRow {
  return {
    id: RESULT_ID,
    camera_id: 'camera-1',
    captured_at: '2026-10-12T12:00:00.000Z',
    thumbnail_url: null,
    thumbnail_path: null,
    camera_label: null,
    room_id: 'room-1',
    room_name: 'Supply room',
    pending_deltas: [],
    ...overrides,
  };
}

function card(overrides: Partial<InferenceResultRow> = {}): PendingInferenceReview {
  const [review] = buildPendingInferenceReviews([row(overrides)]);
  if (!review) throw new Error('fixture is not a reviewable card');
  return review;
}

function semantic(direction: 'taken' | 'added', extra: Record<string, unknown> = {}) {
  return {
    contract: 'semantic-v1',
    event_type: 'product_change',
    semantic: {
      product: { brand: 'Acme', name: 'Rice', variant: 'Brown', size: '1 kg', package_type: 'bag' },
      quantity: 2,
      direction,
    },
    review: { item_name: 'Acme Rice Brown 1 kg', quantity: 2, direction },
    ...extra,
  };
}

describe('describeReviewCard', () => {
  it('says a product the room does not list is a new item on the shelf', () => {
    expect(
      describeReviewCard(
        card({
          summary: semantic('added', { catalog_selection: { status: 'not_on_list' } }),
          pending_deltas: [{ class_name: 'Acme Rice Brown 1 kg', quantity: 2, confidence: 0 }],
        }),
      ),
    ).toBe('New item on the shelf in Supply room');
  });

  it('names what the camera saw when a taught name suggests a room item (PM-514)', () => {
    // A not_on_list reading the database filled from a name a person taught: the
    // card offers that item in one tap, so the notice must not call it new.
    expect(
      describeReviewCard(
        card({
          summary: semantic('added', {
            catalog_selection: { status: 'not_on_list' },
            catalog_suggestion: {
              suggested_inventory_item_id: '11111111-2222-4333-8444-555555555555',
              reason: 'alias_matched',
            },
          }),
          pending_deltas: [
            {
              source_index: 0,
              class_name: 'Acme Rice Brown 1 kg',
              quantity: 2,
              confidence: 0,
              suggested_inventory_item_id: '11111111-2222-4333-8444-555555555555',
            },
          ],
        }),
      ),
    ).toBe('Camera saw Acme Rice Brown 1 kg added to Supply room');
  });

  it('names what the camera saw taken or put back, as the card shows it', () => {
    expect(
      describeReviewCard(
        card({
          summary: semantic('taken'),
          pending_deltas: [{ class_name: 'Acme Rice Brown 1 kg', quantity: -2, confidence: 0 }],
        }),
      ),
    ).toBe('Camera saw Acme Rice Brown 1 kg taken from Supply room');
    expect(
      describeReviewCard(
        card({
          summary: semantic('added'),
          pending_deltas: [{ class_name: 'Acme Rice Brown 1 kg', quantity: 2, confidence: 0 }],
        }),
      ),
    ).toBe('Camera saw Acme Rice Brown 1 kg added to Supply room');
  });

  it('reads the direction from the change when a text reading carries no review context', () => {
    expect(
      describeReviewCard(
        card({
          summary: { contract: 'text-v1', event_type: 'shelf_change', direction: 'out' },
          pending_deltas: [
            {
              class_name: 'Nitrile Gloves',
              suggested_inventory_item_id: 'item-1',
              quantity: -1,
              confidence: 0.9,
            },
          ],
        }),
      ),
    ).toBe('Camera saw Nitrile Gloves taken from Supply room');
  });

  it('does not guess at a grab the camera could not identify', () => {
    expect(
      describeReviewCard(
        card({
          summary: {
            contract: 'text-v1',
            event_type: 'unresolved_activity',
            subject: 'Unidentified grab',
            review: { item_name: null, quantity: 1, direction: null },
            display_text: 'Something changed on this shelf.',
          },
          pending_deltas: [{ quantity: 0, confidence: 0 }],
        }),
      ),
    ).toBe('Something changed on the shelf in Supply room');
  });

  it('asks for a check, not a confirmation, when the card cannot be approved yet', () => {
    expect(
      describeReviewCard(
        card({
          summary: semantic('taken', { review_reason: 'starting_stock_unknown' }),
          pending_deltas: [{ class_name: 'Acme Rice Brown 1 kg', quantity: -2, confidence: 0 }],
        }),
      ),
    ).toBe('The camera in Supply room needs a quick check');
  });

  it('falls back to the plain count when the room is gone', () => {
    expect(
      describeReviewCard(
        card({
          room_id: null,
          room_name: null,
          summary: semantic('taken'),
          pending_deltas: [{ class_name: 'Acme Rice Brown 1 kg', quantity: -2, confidence: 0 }],
        }),
      ),
    ).toBe('Camera: 1 change to review');
  });

  it('keeps a long product name short enough for a system notification', () => {
    const long = 'Extra Large Heavy Duty Industrial Strength Antibacterial Hand Wipes Refill Pack';
    const title = describeReviewCard(
      card({
        summary: {
          contract: 'text-v1',
          event_type: 'shelf_change',
          review: { item_name: long, quantity: 1, direction: 'taken' },
        },
        pending_deltas: [
          {
            class_name: long,
            suggested_inventory_item_id: 'item-1',
            quantity: -1,
            confidence: 0.9,
          },
        ],
      }),
    );
    expect(title.startsWith('Camera saw Extra Large')).toBe(true);
    expect(title).toContain('…');
    expect(title.endsWith('taken from Supply room')).toBe(true);
    expect(title.length).toBeLessThanOrEqual(200);
  });
});

describe('reviewQueueNoticeContent', () => {
  it('describes a single card and links straight to it', () => {
    expect(
      reviewQueueNoticeContent({
        count: 1,
        card: { resultId: RESULT_ID, title: 'New item on the shelf in Supply room' },
      }),
    ).toEqual({
      title: 'New item on the shelf in Supply room',
      href: `/inventory/review#camera-review-${RESULT_ID}`,
    });
  });

  it('states the count, linking to the queue, once more than one card waits', () => {
    expect(
      reviewQueueNoticeContent({
        count: 3,
        card: { resultId: RESULT_ID, title: 'New item on the shelf in Supply room' },
      }),
    ).toEqual({ title: 'Camera: 3 changes to review', href: '/inventory/review' });
    expect(reviewQueueNoticeContent({ count: 1, card: null })).toEqual({
      title: 'Camera: 1 change to review',
      href: '/inventory/review',
    });
  });

  it('never writes an anchor that is not a card id', () => {
    expect(
      reviewQueueNoticeContent({ count: 1, card: { resultId: 'res-1', title: 'A thing' } }).href,
    ).toBe('/inventory/review');
  });
});

describe('isReviewQueueHref', () => {
  it.each([
    ['/inventory/review', true],
    [`/inventory/review#camera-review-${RESULT_ID}`, true],
    ['/inventory/review#camera-review-res-1', false],
    [`/inventory/review#camera-review-${RESULT_ID}x`, false],
    [`/inventory/review?camera=${RESULT_ID}`, false],
    ['/inventory/review#other', false],
    ['https://evil.example/inventory/review', false],
  ])('%s → %s', (href, expected) => {
    expect(isReviewQueueHref(href)).toBe(expected);
  });
});

const NOW = Date.parse('2026-10-12T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('planReviewNotice', () => {
  it('inserts one notice per audience member when nobody has one yet', () => {
    expect(planReviewNotice({ audience: ['a', 'b'], existing: [], now: NOW })).toEqual({
      insert: ['a', 'b'],
      reissue: [],
      update: [],
      remove: [],
      cutoffIso: ago(REVIEW_ALERT_MIN_INTERVAL_MS),
      keepReadState: false,
    });
  });

  it('re-issues each notice under a new id once the quiet window has passed', () => {
    const plan = planReviewNotice({
      audience: ['a', 'b'],
      existing: [
        { id: 'n-a', userId: 'a', createdAt: ago(REVIEW_ALERT_MIN_INTERVAL_MS) },
        { id: 'n-b', userId: 'b', createdAt: ago(60 * 60_000) },
      ],
      now: NOW,
    });
    expect(plan.reissue).toEqual([
      { id: 'n-a', userId: 'a' },
      { id: 'n-b', userId: 'b' },
    ]);
    expect(plan.update).toEqual([]);
    expect(plan.insert).toEqual([]);
  });

  it('updates in place inside the window, so the Desktop shows no second banner', () => {
    const plan = planReviewNotice({
      audience: ['a', 'b', 'c'],
      existing: [
        // One fresh row anywhere in the organization holds the whole window.
        { id: 'n-a', userId: 'a', createdAt: ago(60_000) },
        { id: 'n-b', userId: 'b', createdAt: ago(60 * 60_000) },
      ],
      now: NOW,
    });
    expect(plan.update).toEqual(['n-a', 'n-b']);
    expect(plan.reissue).toEqual([]);
    // Someone who was never told still gets their first notice.
    expect(plan.insert).toEqual(['c']);
  });

  it('removes duplicates and rows of people no longer in the audience', () => {
    const plan = planReviewNotice({
      audience: ['a'],
      existing: [
        { id: 'n-a-old', userId: 'a', createdAt: ago(9 * 60_000) },
        { id: 'n-a-new', userId: 'a', createdAt: ago(8 * 60_000) },
        { id: 'n-x', userId: 'x', createdAt: ago(60_000) },
      ],
      now: NOW,
    });
    expect(plan.remove.sort()).toEqual(['n-a-old', 'n-x']);
    // The removed row does not hold the window open for the people who remain.
    expect(plan.reissue).toEqual([{ id: 'n-a-new', userId: 'a' }]);
  });

  it('treats an unreadable timestamp as old rather than holding the window forever', () => {
    const plan = planReviewNotice({
      audience: ['a'],
      existing: [{ id: 'n-a', userId: 'a', createdAt: 'not a date' }],
      now: NOW,
    });
    expect(plan.reissue).toEqual([{ id: 'n-a', userId: 'a' }]);
  });

  it('defaults to the new-card plan, which makes a re-issued or updated row unread', () => {
    const existing = [{ id: 'n-a', userId: 'a', createdAt: ago(60 * 60_000) }];
    expect(planReviewNotice({ audience: ['a'], existing, now: NOW, mode: 'new_card' })).toEqual(
      planReviewNotice({ audience: ['a'], existing, now: NOW }),
    );
    expect(planReviewNotice({ audience: ['a'], existing, now: NOW }).keepReadState).toBe(false);
  });

  describe("'decided' mode (after someone answers a card)", () => {
    it('rewrites the words on the same row, keeping its id and read state', () => {
      const plan = planReviewNotice({
        audience: ['a'],
        // Old enough that a new card would re-issue it; a decision never does.
        existing: [{ id: 'n-a', userId: 'a', createdAt: ago(60 * 60_000) }],
        now: NOW,
        mode: 'decided',
      });
      expect(plan).toMatchObject({
        insert: [],
        reissue: [],
        update: ['n-a'],
        remove: [],
        keepReadState: true,
      });
    });

    it('gives nobody a first row: answering a card is not news', () => {
      const plan = planReviewNotice({
        audience: ['a', 'b'],
        existing: [{ id: 'n-a', userId: 'a', createdAt: ago(60_000) }],
        now: NOW,
        mode: 'decided',
      });
      expect(plan.insert).toEqual([]);
      expect(plan.update).toEqual(['n-a']);
    });

    it('is an empty plan when nobody has a row', () => {
      expect(
        planReviewNotice({ audience: ['a', 'b'], existing: [], now: NOW, mode: 'decided' }),
      ).toMatchObject({ insert: [], reissue: [], update: [], remove: [], keepReadState: true });
    });

    it('still removes duplicates and rows of people outside the audience', () => {
      const plan = planReviewNotice({
        audience: ['a'],
        existing: [
          { id: 'n-a-old', userId: 'a', createdAt: ago(9 * 60_000) },
          { id: 'n-a-new', userId: 'a', createdAt: ago(8 * 60_000) },
          { id: 'n-x', userId: 'x', createdAt: ago(60_000) },
        ],
        now: NOW,
        mode: 'decided',
      });
      expect(plan.remove.sort()).toEqual(['n-a-old', 'n-x']);
      expect(plan.update).toEqual(['n-a-new']);
    });
  });

  describe("'daily' mode (the daily cron)", () => {
    it('never re-issues, so an unchanged backlog raises no new banner', () => {
      const plan = planReviewNotice({
        audience: ['a', 'b'],
        existing: [
          { id: 'n-a', userId: 'a', createdAt: ago(24 * 60 * 60_000) },
          { id: 'n-b', userId: 'b', createdAt: ago(REVIEW_ALERT_MIN_INTERVAL_MS) },
        ],
        now: NOW,
        mode: 'daily',
      });
      expect(plan).toMatchObject({
        insert: [],
        reissue: [],
        update: ['n-a', 'n-b'],
        keepReadState: true,
      });
    });

    it('gives a first row to an audience member who has none', () => {
      const plan = planReviewNotice({
        audience: ['a', 'b'],
        existing: [{ id: 'n-a', userId: 'a', createdAt: ago(24 * 60 * 60_000) }],
        now: NOW,
        mode: 'daily',
      });
      expect(plan.insert).toEqual(['b']);
      expect(plan.reissue).toEqual([]);
      expect(plan.update).toEqual(['n-a']);
    });
  });
});

describe('reviewNoticeAudience', () => {
  const members = [
    { id: 'owner-1', role: 'owner' },
    { id: 'manager-1', role: 'manager' },
    { id: 'staff-1', role: 'staff' },
  ];

  it('keeps everyone whose role can answer camera cards, staff included', () => {
    expect(reviewNoticeAudience(members, ['owner', 'manager', 'staff'])).toEqual([
      'owner-1',
      'manager-1',
      'staff-1',
    ]);
  });

  it('drops a role that cannot answer camera cards', () => {
    expect(reviewNoticeAudience(members, ['owner', 'manager'])).toEqual(['owner-1', 'manager-1']);
  });

  it('is empty when no role can answer camera cards', () => {
    expect(reviewNoticeAudience(members, [])).toEqual([]);
  });

  it('lists each person once, in the order given', () => {
    expect(
      reviewNoticeAudience(
        [
          { id: 'staff-1', role: 'staff' },
          { id: 'owner-1', role: 'owner' },
          { id: 'staff-1', role: 'staff' },
        ],
        ['staff', 'owner', 'staff'],
      ),
    ).toEqual(['staff-1', 'owner-1']);
  });
});

describe('extraReviewNoticeIds', () => {
  it('keeps the newest row per person, breaking ties by id, so racing writers agree', () => {
    const createdAt = ago(0);
    expect(
      extraReviewNoticeIds([
        { id: 'n-1', userId: 'a', createdAt },
        { id: 'n-2', userId: 'a', createdAt },
        { id: 'n-3', userId: 'a', createdAt: ago(1_000) },
        { id: 'n-4', userId: 'b', createdAt },
      ]).sort(),
    ).toEqual(['n-1', 'n-3']);
  });
});
