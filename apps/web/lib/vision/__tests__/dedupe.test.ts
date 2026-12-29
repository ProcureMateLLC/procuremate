import { describe, expect, it } from 'vitest';
import { dedupeSameShelfItems } from '@/lib/vision/dedupe';
import type { VisionItem } from '@/lib/vision/normalize';

function item(overrides: Partial<VisionItem>): VisionItem {
  return {
    product_name: 'Poland Spring Water',
    quantity: 1,
    count_confidence: 'high',
    visible_codes: [],
    ...overrides,
  };
}

describe('dedupeSameShelfItems', () => {
  it('returns non-duplicated items unchanged', () => {
    const items = [
      item({ product_name: 'Water', image_index: 1 }),
      item({ product_name: 'Cereal', image_index: 2 }),
    ];
    expect(dedupeSameShelfItems(items)).toEqual(items);
  });

  it('collapses the same product across frames to one row with the max count', () => {
    const items = [
      item({ quantity: 10, image_index: 1 }),
      item({ quantity: 12, image_index: 2 }),
      item({ quantity: 11, image_index: 3 }),
    ];
    const out = dedupeSameShelfItems(items);
    expect(out).toHaveLength(1);
    expect(out[0]!.quantity).toBe(12);
    expect(out[0]!.image_index).toBe(2);
  });

  it('flags a collapsed row low when frame counts disagreed', () => {
    const out = dedupeSameShelfItems([
      item({ quantity: 10, image_index: 1 }),
      item({ quantity: 12, image_index: 2 }),
    ]);
    expect(out[0]!.count_confidence).toBe('low');
  });

  it('keeps an entirely uncountable product unknown and never treats it as zero', () => {
    expect(
      dedupeSameShelfItems([
        item({ quantity: null, count_confidence: 'low', image_index: 1 }),
        item({ quantity: null, count_confidence: 'low', image_index: 2 }),
      ]),
    ).toMatchObject([{ quantity: null, count_confidence: 'low' }]);
    expect(
      dedupeSameShelfItems([
        item({ quantity: null, count_confidence: 'low', image_index: 1 }),
        item({ quantity: 0, image_index: 2 }),
      ]),
    ).toMatchObject([{ quantity: 0, image_index: 2, count_confidence: 'low' }]);
  });

  it('keeps high confidence only when every frame agreed and was high', () => {
    const agreed = dedupeSameShelfItems([
      item({ quantity: 12, image_index: 1 }),
      item({ quantity: 12, image_index: 2 }),
    ]);
    expect(agreed[0]!.count_confidence).toBe('high');

    const oneLow = dedupeSameShelfItems([
      item({ quantity: 12, image_index: 1 }),
      item({ quantity: 12, image_index: 2, count_confidence: 'low' }),
    ]);
    expect(oneLow[0]!.count_confidence).toBe('low');
  });

  it('groups by canonical code ahead of the (name, brand) key', () => {
    const out = dedupeSameShelfItems([
      item({ product_name: 'PS Water 24pk', visible_codes: ['012345678905'], quantity: 2 }),
      item({ product_name: 'Poland Spring Case', visible_codes: ['012345678905'], quantity: 3 }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.quantity).toBe(3);
  });

  it('treats different brands with the same name as different products', () => {
    const out = dedupeSameShelfItems([
      item({ product_name: 'Water', brand: 'Poland Spring' }),
      item({ product_name: 'Water', brand: 'Dasani' }),
    ]);
    expect(out).toHaveLength(2);
  });

  it('unions visible codes across frames', () => {
    const out = dedupeSameShelfItems([
      item({ quantity: 2, visible_codes: [] }),
      item({ quantity: 2, visible_codes: ['012345678905'] }),
    ]);
    expect(out[0]!.visible_codes).toEqual(['012345678905']);
  });
});

describe('dedupeSameShelfItems — detector evidence must not outlive its count', () => {
  const base = {
    visible_codes: [] as string[],
    count_confidence: 'high' as const,
  };

  it('drops the detector verdict when frames disagreed and the count was downgraded', () => {
    // The representative frame's detector confirmed 6. Another frame saw 4, so the
    // merged count is no longer corroborated — carrying `detector_confirmed` through
    // would leave the item claiming confirmation next to count_confidence 'low',
    // which the published contract says is impossible.
    const merged = dedupeSameShelfItems([
      {
        ...base,
        product_name: 'Ensure',
        quantity: 6,
        detector_count: 6,
        count_source: 'detector_confirmed',
      },
      { ...base, product_name: 'Ensure', quantity: 4 },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.count_confidence).toBe('low');
    expect(merged[0]).not.toHaveProperty('count_source');
    expect(merged[0]).not.toHaveProperty('detector_count');
  });

  it('keeps the detector verdict when every frame agreed', () => {
    const merged = dedupeSameShelfItems([
      {
        ...base,
        product_name: 'Ensure',
        quantity: 6,
        detector_count: 6,
        count_source: 'detector_confirmed',
      },
      {
        ...base,
        product_name: 'Ensure',
        quantity: 6,
        detector_count: 6,
        count_source: 'detector_confirmed',
      },
    ]);
    expect(merged[0]!.count_confidence).toBe('high');
    expect(merged[0]!.count_source).toBe('detector_confirmed');
    expect(merged[0]!.detector_count).toBe(6);
  });
});
