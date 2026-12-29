import { describe, it, expect } from 'vitest';
import { httpUrlFrom, landedCost, loadItemFindings } from '../findings';

const ORG = 'org-1';
const ITEM = 'item-1';

// Thenable query-builder mock: any chained method returns the builder; awaiting
// it resolves to { data, error }. loadItemFindings runs two such queries via
// Promise.all — both resolve to the same canned rows here (we test the transform,
// not the DB's is_current/order filters).
function mockSb(rows: unknown[]) {
  const builder: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'order', 'not', 'is']) builder[m] = () => builder;
  (builder as { then: unknown }).then = (resolve: (v: unknown) => void) =>
    resolve({ data: rows, error: null });
  return { from: () => builder } as never;
}

describe('httpUrlFrom', () => {
  it('extracts the url from an "engine v1: <url>" source', () => {
    expect(httpUrlFrom('engine v1: https://shop.test/x')).toBe('https://shop.test/x');
  });
  it('returns null when there is no url (estimate row)', () => {
    expect(httpUrlFrom('manual estimate')).toBeNull();
    expect(httpUrlFrom(null)).toBeNull();
  });
});

describe('landedCost', () => {
  it('is per-each unit_price times pack size plus shipping', () => {
    expect(landedCost({ unit_price: 0.07, pack_size: 100, shipping: 0 })).toBeCloseTo(7);
    expect(landedCost({ unit_price: 2, pack_size: 1, shipping: 1.5 })).toBeCloseTo(3.5);
    expect(landedCost({ unit_price: null, pack_size: null, shipping: null })).toBe(0);
  });
});

describe('loadItemFindings', () => {
  it('returns verified offers (cheapest unit_price first), currentBest, and history; drops unverified rows', async () => {
    const rows = [
      {
        unit_price: 0.07,
        pack_size: 100,
        shipping: 0,
        source: 'engine v1: https://a.test/x',
        quoted_at: '2026-05-01',
        vendors: { name: 'MedSupply' },
      },
      {
        unit_price: 0.12,
        pack_size: 100,
        shipping: 1,
        source: 'https://b.test/y',
        quoted_at: '2026-05-10',
        vendors: { name: 'Acme' },
      },
      {
        unit_price: 0.05,
        pack_size: 100,
        shipping: 9,
        source: 'manual estimate',
        quoted_at: '2026-05-15',
        vendors: { name: 'NoUrl' },
      },
    ];
    const r = await loadItemFindings(mockSb(rows), ORG, ITEM);
    expect(r.offers).toHaveLength(2);
    expect(r.currentBest?.vendor).toBe('MedSupply');
    expect(r.currentBest?.landed).toBeCloseTo(7);
    expect(r.offers[0]?.packPrice).toBeCloseTo(7);
    expect(r.offers[0]?.perEach).toBeCloseTo(0.07);
    expect(r.history).toHaveLength(2);
    expect(r.history[0]?.sourceUrl).toBe('https://a.test/x');
  });

  it('returns nulls/empties when there are no verified findings', async () => {
    const r = await loadItemFindings(
      mockSb([
        {
          unit_price: 1,
          pack_size: 1,
          shipping: 0,
          source: null,
          quoted_at: '2026-05-01',
          vendors: { name: 'X' },
        },
      ]),
      ORG,
      ITEM,
    );
    expect(r.currentBest).toBeNull();
    expect(r.offers).toEqual([]);
    expect(r.history).toEqual([]);
  });

  it('throws the RPC error message', async () => {
    const errSb = {
      from: () => {
        const b: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'order', 'not', 'is']) b[m] = () => b;
        (b as { then: unknown }).then = (res: (v: unknown) => void) =>
          res({ data: null, error: { message: 'boom' } });
        return b;
      },
    } as never;
    await expect(loadItemFindings(errSb, ORG, ITEM)).rejects.toThrow('boom');
  });
});
