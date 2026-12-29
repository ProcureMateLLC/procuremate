import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ShelfParseModule from '../shelf-parse';
import type { createClient } from '@/lib/supabase/server';

const mocks = vi.hoisted(() => ({ parseShelfItems: vi.fn(), topCatalogMatch: vi.fn() }));
vi.mock('@/lib/vision/shelf-parse', async () => ({
  ...(await vi.importActual<typeof ShelfParseModule>('@/lib/vision/shelf-parse')),
  parseShelfItems: mocks.parseShelfItems,
}));
vi.mock('@/lib/inventory/catalog-match', () => ({ topCatalogMatch: mocks.topCatalogMatch }));
import { identifyShelfItems } from '../shelf-scan';
import { ShelfParseIncompleteError } from '../shelf-parse';

const client = {} as Awaited<ReturnType<typeof createClient>>;
const input = {
  base64: 'cGhvdG8=',
  caller: 'test:shelf',
  mime: 'image/png' as const,
  organizationId: 'org-1',
  vertical: 'medical_clinic' as const,
  roomId: 'room-1',
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.topCatalogMatch.mockResolvedValue(null);
});

describe('identifyShelfItems', () => {
  it('matches the detected codes in the selected room without fabricating an unknown count', async () => {
    mocks.parseShelfItems.mockResolvedValue({
      engine: 'claude',
      items: [
        {
          name: 'Gloves',
          quantity: null,
          unit: 'box',
          brand: 'Acme',
          category: 'Supplies',
          reorder: 0,
          visible_codes: ['(01)00850027643142', 'unreadable'],
          count_confidence: 'high',
          region_box: [10, 20, 300, 400],
          appearance_box: [100, 100, 200, 200],
        },
      ],
    });
    const result = await identifyShelfItems(client, input);
    expect(result).toMatchObject({
      engine: 'claude',
      items: [
        {
          name: 'Gloves',
          quantity: null,
          unit: 'box',
          brand: 'Acme',
          category: 'Supplies',
          reorder: 0,
          visible_codes: ['00850027643142'],
          count_confidence: 'low',
          suggestion: null,
          region_box: [10, 20, 300, 400],
        },
      ],
    });
    for (const item of result.items) expect(item).not.toHaveProperty('appearance_box');
    expect(mocks.parseShelfItems).toHaveBeenCalledWith(input);
    expect(mocks.topCatalogMatch).toHaveBeenCalledWith(
      client,
      'org-1',
      'Gloves',
      ['00850027643142'],
      'room-1',
    );
  });

  it('asks for smaller sections instead of silently discarding products at the lookup cap', async () => {
    mocks.parseShelfItems.mockResolvedValue({
      items: Array.from({ length: 41 }, (_, index) => ({
        name: `Item ${index}`,
        quantity: 1,
        unit: 'each',
      })),
    });
    await expect(identifyShelfItems(client, input)).rejects.toBeInstanceOf(
      ShelfParseIncompleteError,
    );
    expect(mocks.topCatalogMatch).not.toHaveBeenCalled();
  });
});
