import { describe, it, expect, vi } from 'vitest';
import { bestOfferPerVendor, canonicalSiblingIds } from '../canonical-offers';

function offer(vendor_id: string, unit_price: number, packSize = 1, shipping = 0) {
  return { vendor_id, unit_price, pack_size: packSize, shipping };
}

describe('bestOfferPerVendor', () => {
  it('keeps one offer per vendor — the cheapest landed unit', () => {
    const rows = bestOfferPerVendor([offer('v1', 10), offer('v1', 4), offer('v2', 6)]);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.vendor_id === 'v1')?.unit_price).toBe(4);
  });

  it('compares landed cost, not sticker price', () => {
    // unit_price is already per-unit; pack size amortizes the shipping across
    // it. $10/unit + $20 shipping over a pack of 10 ($12 landed) beats the same
    // $10/unit shipped as a single ($30 landed).
    const rows = bestOfferPerVendor([offer('v1', 10, 1, 20), offer('v1', 10, 10, 20)]);
    expect(rows[0]?.pack_size).toBe(10);
  });

  it('accounts for shipping', () => {
    const rows = bestOfferPerVendor([offer('v1', 10, 1, 0), offer('v1', 9, 1, 20)]);
    expect(rows[0]?.unit_price).toBe(10);
  });

  it('returns cheapest-first', () => {
    const rows = bestOfferPerVendor([offer('v2', 9), offer('v1', 3), offer('v3', 6)]);
    expect(rows.map((r) => r.vendor_id)).toEqual(['v1', 'v3', 'v2']);
  });

  it('handles an empty list', () => {
    expect(bestOfferPerVendor([])).toEqual([]);
  });
});

function sbFor(canonical: string | null, siblings: string[]) {
  const calls: { table: string; filters: [string, unknown][] }[] = [];
  return {
    from: vi.fn((table: string) => {
      const filters: [string, unknown][] = [];
      calls.push({ table, filters });
      const b: Record<string, unknown> = {};
      const chain =
        (name: string) =>
        (...args: unknown[]) => {
          filters.push([name, args]);
          return b;
        };
      b.select = chain('select');
      b.eq = chain('eq');
      b.is = chain('is');
      b.maybeSingle = () =>
        Promise.resolve({ data: { canonical_item_id: canonical }, error: null });
      b.then = (resolve: (v: unknown) => unknown) =>
        resolve({ data: siblings.map((id) => ({ id })), error: null });
      return b;
    }),
  } as never;
}

describe('canonicalSiblingIds', () => {
  it('returns every room-row sharing the product', async () => {
    const sb = sbFor('canon-1', ['i1', 'i2', 'i3']);
    await expect(canonicalSiblingIds(sb, 'org-1', 'i1')).resolves.toEqual(['i1', 'i2', 'i3']);
  });

  it('falls back to the item alone when it has no canonical id', async () => {
    // A "help me" row that has not been matched to a product yet.
    const sb = sbFor(null, []);
    await expect(canonicalSiblingIds(sb, 'org-1', 'i9')).resolves.toEqual(['i9']);
  });

  it('always includes the requested row even if the sibling read omits it', async () => {
    const sb = sbFor('canon-1', ['i2', 'i3']);
    await expect(canonicalSiblingIds(sb, 'org-1', 'i1')).resolves.toEqual(['i1', 'i2', 'i3']);
  });
});
