import { describe, expect, it } from 'vitest';
import {
  boundingBoxSchema,
  chatParseSchema,
  inventoryAdjustSchema,
  inventoryCreateSchema,
  sourceSchema,
  verticalSchema,
} from '@/lib/validation/schemas';

// Valid RFC 4122 v4 UUID: version=4, variant=10xx.
const UUID = '00000000-0000-4000-8000-000000000001';

describe('verticalSchema', () => {
  it('accepts every supported vertical', () => {
    for (const v of [
      'homeless_shelter',
      'grocery_store',
      'pharmacy',
      'food_bank',
      'medical_clinic',
      'restaurant',
      'other',
    ] as const) {
      expect(verticalSchema.safeParse(v).success).toBe(true);
    }
  });

  it('rejects unknown verticals', () => {
    expect(verticalSchema.safeParse('saloon').success).toBe(false);
    expect(verticalSchema.safeParse('').success).toBe(false);
    expect(verticalSchema.safeParse(null).success).toBe(false);
  });
});

describe('sourceSchema', () => {
  it('accepts the supported source enum values', () => {
    for (const s of ['purchased', 'grant_funded', 'sample', 'waste', 'unknown'] as const) {
      expect(sourceSchema.safeParse(s).success).toBe(true);
    }
  });

  it('rejects unknown source values', () => {
    expect(sourceSchema.safeParse('stolen').success).toBe(false);
  });
});

describe('boundingBoxSchema', () => {
  it('accepts coordinates in [0,1]', () => {
    expect(boundingBoxSchema.safeParse({ x: 0, y: 0.5, width: 0.25, height: 1 }).success).toBe(
      true,
    );
  });

  it('rejects values outside [0,1]', () => {
    expect(boundingBoxSchema.safeParse({ x: -0.1, y: 0.5, width: 0.25, height: 1 }).success).toBe(
      false,
    );
    expect(boundingBoxSchema.safeParse({ x: 0, y: 0.5, width: 1.1, height: 1 }).success).toBe(
      false,
    );
  });

  it('rejects missing keys', () => {
    expect(boundingBoxSchema.safeParse({ x: 0, y: 0 }).success).toBe(false);
  });
});

describe('inventoryCreateSchema', () => {
  it('accepts a minimal payload (display_name only) and defaults quantity to 0', () => {
    const parsed = inventoryCreateSchema.safeParse({ display_name: 'Bandages' });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.quantity_on_hand).toBe(0);
  });

  it('accepts a full payload', () => {
    expect(
      inventoryCreateSchema.safeParse({
        display_name: 'Bandages',
        canonical_item_id: UUID,
        category: 'first-aid',
        zone_id: UUID,
        quantity_on_hand: 12,
        reorder_point: 4,
        initial_source: 'purchased',
      }).success,
    ).toBe(true);
  });

  it('rejects negative quantity', () => {
    expect(
      inventoryCreateSchema.safeParse({ display_name: 'Bandages', quantity_on_hand: -1 }).success,
    ).toBe(false);
  });

  it('rejects non-integer quantity', () => {
    expect(
      inventoryCreateSchema.safeParse({ display_name: 'Bandages', quantity_on_hand: 1.5 }).success,
    ).toBe(false);
  });

  it('rejects empty display_name', () => {
    expect(inventoryCreateSchema.safeParse({ display_name: '' }).success).toBe(false);
  });
});

describe('inventoryAdjustSchema', () => {
  it('accepts non-zero delta with a valid source', () => {
    expect(inventoryAdjustSchema.safeParse({ delta: 5, source: 'purchased' }).success).toBe(true);
    expect(inventoryAdjustSchema.safeParse({ delta: -2, source: 'waste' }).success).toBe(true);
  });

  it('rejects delta of zero', () => {
    expect(inventoryAdjustSchema.safeParse({ delta: 0, source: 'purchased' }).success).toBe(false);
  });

  it('rejects non-integer delta', () => {
    expect(inventoryAdjustSchema.safeParse({ delta: 1.5, source: 'purchased' }).success).toBe(
      false,
    );
  });
});

describe('chatParseSchema', () => {
  it('accepts a normal message', () => {
    expect(chatParseSchema.safeParse({ message: 'I have 50 boxes of gloves' }).success).toBe(true);
  });

  it('rejects empty message', () => {
    expect(chatParseSchema.safeParse({ message: '' }).success).toBe(false);
  });

  it('rejects messages over 4000 chars', () => {
    expect(chatParseSchema.safeParse({ message: 'x'.repeat(4001) }).success).toBe(false);
  });
});
