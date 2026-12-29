import { describe, expect, it } from 'vitest';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import {
  RPC_ALREADY_REVIEWED,
  RPC_NEEDS_SETUP,
  RPC_NOT_A_PRODUCT_READING,
  RPC_ROOM_UNAVAILABLE,
  addToRoomBodySchema,
  alreadyOnListMessage,
  planAddFromReading,
  type AddPlanContext,
  type AddReadingRow,
} from '../add-to-room';

const USER = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';

function reading(overrides: Partial<AddReadingRow> = {}, summary: Record<string, unknown> = {}) {
  return {
    status: 'needs_review',
    reviewed_by: null,
    pending_deltas: [
      { source_index: 0, class_name: 'Listerine Cool Mint', quantity: -1, unit_name: 'bottle' },
    ],
    summary: {
      contract: 'semantic-v1',
      review_reason: 'semantic_policy_not_accepted',
      semantic: {
        product: {
          name: 'Cool Mint',
          brand: 'Listerine',
          variant: '',
          size: '',
          package_type: 'jar',
        },
      },
      ...summary,
    },
    ...overrides,
  };
}

const ALLOWED: AddPlanContext = {
  userId: USER,
  capabilities: { visionAccept: true, inventoryCreate: true, inventoryAdjust: true },
  room: { name: 'Supply room' },
};

describe('addToRoomBodySchema', () => {
  it('takes a trimmed name and a whole shelf count, 0 included', () => {
    expect(
      addToRoomBodySchema.parse({ display_name: '  Listerine Cool Mint ', quantity_on_shelf: 0 }),
    ).toEqual({ display_name: 'Listerine Cool Mint', quantity_on_shelf: 0 });
    expect(
      addToRoomBodySchema.parse({
        display_name: 'x'.repeat(200),
        quantity_on_shelf: MAX_INFERENCE_DELTA_QUANTITY,
      }).quantity_on_shelf,
    ).toBe(MAX_INFERENCE_DELTA_QUANTITY);
  });

  it.each([
    { display_name: 'Rinse', quantity_on_shelf: -1 },
    { display_name: 'Rinse', quantity_on_shelf: 1.5 },
    { display_name: 'Rinse', quantity_on_shelf: MAX_INFERENCE_DELTA_QUANTITY + 1 },
    { display_name: '   ', quantity_on_shelf: 1 },
    { display_name: 'x'.repeat(201), quantity_on_shelf: 1 },
    { display_name: 'Rinse' },
    { display_name: 'Rinse', quantity_on_shelf: 1, source_index: 0 },
  ])('refuses %o', (body) => {
    expect(addToRoomBodySchema.safeParse(body).success).toBe(false);
  });
});

describe('addToRoomBodySchema count_from_camera', () => {
  it('takes the flag that the count is the camera’s own, and nothing else beside it', () => {
    expect(
      addToRoomBodySchema.parse({
        display_name: 'Rinse',
        quantity_on_shelf: 2,
        count_from_camera: true,
      }),
    ).toEqual({ display_name: 'Rinse', quantity_on_shelf: 2, count_from_camera: true });
    expect(
      addToRoomBodySchema.safeParse({
        display_name: 'Rinse',
        quantity_on_shelf: 2,
        count_from_camera: 'yes',
      }).success,
    ).toBe(false);
  });
});

describe('planAddFromReading', () => {
  it('adds a waiting camera product reading with its package word', () => {
    expect(planAddFromReading(reading(), ALLOWED)).toEqual({ kind: 'add', packageType: 'jar' });
  });

  it.each([
    'stock_count_unobserved',
    'earlier_movement_unresolved',
    'quantity_state_conflict',
    'stock_changed_after_observation',
    'possible_recorded_duplicate',
  ])('allows an add for the database-reviewable reason %s', (reason) => {
    expect(planAddFromReading(reading({}, { review_reason: reason }), ALLOWED)).toEqual({
      kind: 'add',
      packageType: 'jar',
    });
  });

  it('answers this person’s own earlier add with the row it made', () => {
    const added = reading(
      { status: 'rejected', reviewed_by: USER, pending_deltas: null },
      { review_resolution: 'added_to_room', added_inventory_item_id: ITEM },
    );
    expect(planAddFromReading(added, ALLOWED)).toEqual({ kind: 'replay', itemId: ITEM });
  });

  it('tells anyone else, or any other decision, it was already reviewed', () => {
    const added = reading(
      { status: 'rejected', reviewed_by: 'someone-else', pending_deltas: null },
      { review_resolution: 'added_to_room', added_inventory_item_id: ITEM },
    );
    expect(planAddFromReading(added, ALLOWED)).toEqual({
      kind: 'refuse',
      message: RPC_ALREADY_REVIEWED,
    });
    expect(planAddFromReading(reading({ status: 'approved' }), ALLOWED)).toEqual({
      kind: 'refuse',
      message: RPC_ALREADY_REVIEWED,
    });
    expect(planAddFromReading(reading({ status: 'rejected', reviewed_by: USER }), ALLOWED)).toEqual(
      { kind: 'refuse', message: RPC_ALREADY_REVIEWED },
    );
  });

  it('refuses before any product is resolved, in the RPC’s order and words', () => {
    const without = (capabilities: Partial<AddPlanContext['capabilities']>) => ({
      ...ALLOWED,
      capabilities: { ...ALLOWED.capabilities, ...capabilities },
    });
    expect(planAddFromReading(reading(), without({ visionAccept: false }))).toEqual({
      kind: 'refuse',
      message: 'forbidden: capability',
    });
    expect(planAddFromReading(reading(), without({ inventoryCreate: false }))).toEqual({
      kind: 'refuse',
      message: 'forbidden: capability',
    });
    expect(planAddFromReading(reading(), without({ inventoryAdjust: false }))).toEqual({
      kind: 'refuse',
      message: 'forbidden: capability',
    });
    expect(
      planAddFromReading(reading({}, { review_reason: 'multiple_camera_coverage' }), ALLOWED),
    ).toEqual({ kind: 'refuse', message: RPC_NEEDS_SETUP });
    expect(planAddFromReading(reading(), { ...ALLOWED, room: null })).toEqual({
      kind: 'refuse',
      message: RPC_ROOM_UNAVAILABLE,
    });
    expect(planAddFromReading(reading(), { ...ALLOWED, room: { name: ' Unassigned ' } })).toEqual({
      kind: 'refuse',
      message: RPC_ROOM_UNAVAILABLE,
    });
  });

  it.each([
    ['a text question', reading({}, { contract: 'text-v1' })],
    ['two changes', reading({ pending_deltas: [{ quantity: -1 }, { quantity: -1 }] })],
    [
      'a change already naming an item',
      reading({ pending_deltas: [{ quantity: -1, inventory_item_id: ITEM }] }),
    ],
    ['no proposal', reading({ pending_deltas: null })],
    ['a proposal that is not an object', reading({ pending_deltas: [1] })],
    ['no package word', reading({}, { semantic: { product: { name: 'Cool Mint' } } })],
    [
      'a package the camera cannot report',
      reading({}, { semantic: { product: { name: 'Cool Mint', package_type: 'case' } } }),
    ],
  ])('refuses %s as not a camera product reading', (_label, row) => {
    expect(planAddFromReading(row, ALLOWED)).toEqual({
      kind: 'refuse',
      message: RPC_NOT_A_PRODUCT_READING,
    });
  });
});

describe('alreadyOnListMessage', () => {
  it('leads to the row when it was on the list before the camera saw this', () => {
    expect(
      alreadyOnListMessage({
        name: 'Acme Rinse',
        roomName: 'Supply room',
        addedAfterReading: false,
      }),
    ).toBe('Acme Rinse is already on Supply room’s list. Pick it in the list below.');
  });

  it('says Nothing changed when the row was added after it', () => {
    expect(
      alreadyOnListMessage({
        name: 'Acme Rinse',
        roomName: 'Supply room',
        addedAfterReading: true,
      }),
    ).toBe(
      'You added Acme Rinse after this change, so its count already includes it. Choose Nothing changed.',
    );
  });

  it('still reads without a name or a room', () => {
    expect(alreadyOnListMessage({ name: null, roomName: null, addedAfterReading: false })).toBe(
      'This product is already on this room’s list. Pick it in the list below.',
    );
  });
});
