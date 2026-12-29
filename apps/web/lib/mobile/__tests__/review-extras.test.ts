import { describe, expect, it } from 'vitest';
import {
  buildPendingInferenceReviews,
  type CardItem,
  type InferenceResultRow,
  type UndecidedReading,
} from '@/lib/inventory/pending-inference';
import { buildMobileReviewExtras, toMobileAddResult } from '../review-extras';

const ROOM_ID = '44444444-4444-4444-8444-444444444444';
const CHOICE = '5f910126-0000-4000-8000-0000000000aa';
const NOT_ON_LIST = {
  contract: 'room-catalog-v1',
  snapshot_id: `sha256:${'a'.repeat(64)}`,
  status: 'not_on_list',
  inventory_item_id: null,
};
const MATCHED = { ...NOT_ON_LIST, status: 'matched', inventory_item_id: CHOICE };

/** A semantic camera reading as the gate leaves it, waiting in Supply. */
function reading(
  options: {
    id?: string;
    selection?: Record<string, unknown>;
    stamp?: Record<string, unknown>;
    direction?: 'added' | 'taken';
    quantity?: number;
    packageType?: string;
    checked?: boolean;
  } = {},
): InferenceResultRow {
  const {
    id = 'res-1',
    selection = NOT_ON_LIST,
    stamp,
    direction = 'added',
    quantity = 2,
    packageType = 'bottle',
    checked = true,
  } = options;
  return {
    id,
    camera_id: 'camera-1',
    captured_at: '2026-10-12T12:00:00.000Z',
    created_at: '2026-10-12T12:00:05.000Z',
    thumbnail_url: null,
    thumbnail_path: null,
    camera_label: 'Supply',
    room_id: ROOM_ID,
    room_name: 'Supply',
    pending_deltas: [
      {
        source_index: 0,
        quantity: direction === 'taken' ? -quantity : quantity,
        class_name: 'Listerine Cool Mint',
        unit_name: packageType,
      },
    ],
    summary: {
      contract: 'semantic-v1',
      event_type: 'product_change',
      review_reason: 'semantic_policy_not_accepted',
      semantic: {
        product: {
          name: 'Cool Mint',
          brand: 'Listerine',
          variant: '',
          size: '',
          package_type: packageType,
        },
        quantity,
        quantity_basis: 'package_count',
        direction,
      },
      catalog_selection: selection,
      ...(checked
        ? {
            quantity_evidence: {
              kind: 'individual',
              packages_moved: quantity,
              units_per_package: 1,
              label_text: '',
              before: null,
              after: null,
            },
          }
        : {}),
      ...(stamp ? { catalog_suggestion: stamp } : {}),
      review: { item_name: 'Listerine Cool Mint', quantity, direction },
    },
  };
}

function waiting(row: InferenceResultRow): UndecidedReading {
  return { id: row.id, source_room_id: row.room_id, summary: row.summary };
}

/** Built as the phone's read builds it: with every reading waiting in the room. */
function card(row: InferenceResultRow, others: InferenceResultRow[] = []) {
  return buildPendingInferenceReviews([row], Date.now(), [row, ...others].map(waiting))[0]!;
}

describe('buildMobileReviewExtras', () => {
  it('asks for the shelf count instead of offering an unchecked one-tap add', () => {
    expect(buildMobileReviewExtras(card(reading({ checked: false })), []).add).toMatchObject({
      ask: 'count_on_shelf',
      shelfCount: null,
      primary: true,
    });
  });

  it('offers the one-tap add, with the camera’s count and its unit words, when it saw it go on', () => {
    expect(buildMobileReviewExtras(card(reading()), [])).toEqual({
      question: 'Listerine Cool Mint isn’t on Supply’s list.',
      add: {
        name: 'Listerine Cool Mint',
        packageType: 'bottle',
        unitOne: 'bottle',
        unitMany: 'bottles',
        primary: true,
        ask: 'confirm_added',
        shelfCount: 2,
      },
      unitSwitch: null,
    });
  });

  it('asks how many are left after a take', () => {
    expect(
      buildMobileReviewExtras(card(reading({ direction: 'taken', quantity: 3 })), []).add,
    ).toMatchObject({ ask: 'count_left', shelfCount: null, primary: true });
  });

  it('asks the shelf count while another reading in the room may be the same product', () => {
    const other = reading({ id: 'res-2', quantity: 1 });
    expect(buildMobileReviewExtras(card(reading(), [other]), []).add).toMatchObject({
      ask: 'count_on_shelf',
      shelfCount: null,
    });
  });

  it('holds the one tap back when the room’s waiting readings are unknown', () => {
    const unknown = buildPendingInferenceReviews([reading()], Date.now(), null)[0]!;
    expect(buildMobileReviewExtras(unknown, []).add).toMatchObject({ ask: 'count_on_shelf' });
  });

  it('makes the add a second choice when an item of the room has the very name the camera read', () => {
    const items: CardItem[] = [{ id: 'item-9', name: 'Listerine Cool Mint', unit: 'bottle' }];
    expect(buildMobileReviewExtras(card(reading()), items).add).toMatchObject({
      primary: false,
      ask: 'count_on_shelf',
    });
  });

  it('pluralises the package the way every other count does', () => {
    expect(buildMobileReviewExtras(card(reading({ packageType: 'box' })), []).add).toMatchObject({
      unitOne: 'box',
      unitMany: 'boxes',
    });
    expect(buildMobileReviewExtras(card(reading({ packageType: 'each' })), []).add).toMatchObject({
      unitOne: 'each',
      unitMany: 'each',
    });
  });

  it('asks a one-at-a-time item whether one is one of the camera’s packages', () => {
    const mismatch = card(
      reading({
        selection: MATCHED,
        stamp: { suggested_inventory_item_id: null, reason: 'unit_mismatch' },
      }),
    );
    const items: CardItem[] = [{ id: CHOICE, name: 'Soap', unit: 'each', quantityOnHand: 50 }];
    expect(buildMobileReviewExtras(mismatch, items)).toMatchObject({
      question: null,
      // As on the web, adding stays a second choice behind "Not tracked yet?".
      add: { primary: false, ask: 'count_on_shelf' },
      unitSwitch: {
        kind: 'count_in_package',
        itemId: CHOICE,
        itemName: 'Soap',
        packageType: 'bottle',
        packageOne: 'bottle',
        packageMany: 'bottles',
        quantityOnHand: 50,
      },
    });
  });

  it('tells an item counted in cases which unit to answer in, and offers no switch', () => {
    const mismatch = card(
      reading({
        selection: MATCHED,
        stamp: { suggested_inventory_item_id: null, reason: 'unit_mismatch' },
      }),
    );
    expect(
      buildMobileReviewExtras(mismatch, [{ id: CHOICE, name: 'Soap', unit: 'case' }]).unitSwitch,
    ).toEqual({
      kind: 'counted_in_other_unit',
      itemId: CHOICE,
      itemName: 'Soap',
      packageMany: 'bottles',
      unitMany: 'cases',
    });
  });

  it('offers nothing for a reading tied to an item the room already lists', () => {
    const suggested = card(
      reading({
        selection: MATCHED,
        stamp: { suggested_inventory_item_id: CHOICE, reason: 'survived' },
      }),
    );
    const tied = {
      ...suggested,
      deltas: suggested.deltas.map((delta) => ({ ...delta, suggestedInventoryItemId: CHOICE })),
    };
    expect(buildMobileReviewExtras(tied, [{ id: CHOICE, name: 'Soap', unit: 'bottle' }])).toEqual({
      question: null,
      add: null,
      unitSwitch: null,
    });
  });

  it('offers nothing on a card whose problem must be fixed first', () => {
    const blocked = { ...card(reading()), issues: ['The room is gone.'] };
    expect(buildMobileReviewExtras(blocked, []).add).toBeNull();
  });
});

describe('toMobileAddResult', () => {
  it('names what the database holds after an add', () => {
    expect(
      toMobileAddResult({
        outcome: 'added',
        inventory_item_id: CHOICE,
        display_name: 'Listerine Cool Mint',
        quantity_on_hand: 2,
        replayed: false,
      }),
    ).toEqual({
      outcome: 'added',
      inventoryItemId: CHOICE,
      displayName: 'Listerine Cool Mint',
      quantityOnHand: 2,
      replayed: false,
    });
  });

  it('carries an already-listed answer and its sentence', () => {
    expect(
      toMobileAddResult({
        outcome: 'already_on_list',
        inventory_item_id: null,
        display_name: null,
        added_after_reading: true,
        message: 'You added it after this change.',
      }),
    ).toEqual({
      outcome: 'already_on_list',
      inventoryItemId: null,
      displayName: null,
      addedAfterReading: true,
      message: 'You added it after this change.',
    });
  });
});

it('uses Dismiss for added-since advice without extending the installed phone contract', () => {
  const review = card(reading());
  const extras = buildMobileReviewExtras(review, [
    { id: 'new', name: 'Cool Mint Listerine', createdAt: '2026-10-12T12:01:00Z' },
  ]);
  expect(extras.question).toContain('You added Cool Mint Listerine to Supply');
  expect(extras.question).toContain('tap Dismiss');
  expect(extras.question).not.toContain('Nothing changed');
  expect(extras.add).toMatchObject({ primary: false, ask: 'count_on_shelf', shelfCount: null });
  expect(Object.keys(extras.add!).sort()).toEqual(
    ['name', 'packageType', 'unitOne', 'unitMany', 'primary', 'ask', 'shelfCount'].sort(),
  );
  expect(JSON.stringify(extras)).not.toMatch(/addedSince|oneTapSettlesAt/);
});
