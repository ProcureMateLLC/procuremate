import { describe, it, expect } from 'vitest';
import {
  buildSavingsRec,
  landedPerUnit,
  landedUnitCost,
  SHIPPING_ESTIMATE,
  type ItemToResearch,
  type ResearchedOffer,
} from '../compute';
import type { UrgencyResult } from '../urgency';

function item(overrides: Partial<ItemToResearch> = {}): ItemToResearch {
  return {
    id: 'i1',
    canonicalItemId: 'c1',
    displayName: 'Nitrile Gloves',
    category: 'ppe',
    identifiers: [],
    currentUnitPrice: 10,
    quantityOnHand: 5,
    ...overrides,
  };
}

function offer(overrides: Partial<ResearchedOffer> = {}): ResearchedOffer {
  return { vendorName: 'CheapCo', unitPrice: 7, packSize: 1, shipping: 0, ...overrides };
}

describe('landedUnitCost — canonical landed-per-unit formula', () => {
  it('amortizes shipping and taxes/fees over the pack', () => {
    // 7 + 5/10 + 2/10 = 7.7
    expect(landedUnitCost({ unitPrice: 7, packSize: 10, shipping: 5, taxesFees: 2 })).toBeCloseTo(
      7.7,
    );
  });

  it('does not amortize when pack size is 1', () => {
    // 7 + 5/1 + 0 = 12
    expect(landedUnitCost({ unitPrice: 7, packSize: 1, shipping: 5 })).toBe(12);
  });

  it('treats null/missing pack, shipping, and taxes as sensible defaults (no regression)', () => {
    // pack -> 1, shipping -> 0, taxes -> 0: bare unit price
    expect(landedUnitCost({ unitPrice: 7 })).toBe(7);
    expect(landedUnitCost({ unitPrice: 7, packSize: null, shipping: null, taxesFees: null })).toBe(
      7,
    );
  });

  it('floors a zero/negative/fractional pack to 1 and clamps negative shipping/taxes to 0', () => {
    expect(landedUnitCost({ unitPrice: 7, packSize: 0, shipping: 5 })).toBe(12);
    expect(landedUnitCost({ unitPrice: 7, packSize: -4, shipping: 5 })).toBe(12);
    expect(landedUnitCost({ unitPrice: 7, packSize: 1, shipping: -5, taxesFees: -2 })).toBe(7);
  });

  it('agrees with the engine and the item page on the same offer (single source of truth)', () => {
    // The engine (landedPerUnit), the buy board, and the item page all route
    // through landedUnitCost, so for a real (known-shipping) offer they match.
    const o: ResearchedOffer = {
      vendorName: 'CheapCo',
      unitPrice: 7,
      packSize: 10,
      shipping: 5,
      taxesFees: 2,
    };
    const engine = landedPerUnit(o);
    // Buy board built from vendor_prices columns (no taxes_fees column there).
    const board = landedUnitCost({
      unitPrice: o.unitPrice,
      packSize: o.packSize,
      shipping: o.shipping,
      taxesFees: o.taxesFees,
    });
    // Item page / vendor-offers route.
    const itemPage = landedUnitCost({
      unitPrice: o.unitPrice,
      packSize: o.packSize,
      shipping: o.shipping,
      taxesFees: o.taxesFees,
    });
    expect(board).toBeCloseTo(engine);
    expect(itemPage).toBeCloseTo(engine);
  });

  it('keeps the engine substituting the conservative estimate for unknown shipping', () => {
    // When shipping is unknown the engine still overstates via SHIPPING_ESTIMATE,
    // amortized over the pack — landedUnitCost with the estimate matches it.
    const o: ResearchedOffer = {
      vendorName: 'CheapCo',
      unitPrice: 7,
      packSize: 10,
      shipping: null,
    };
    expect(landedPerUnit(o)).toBeCloseTo(
      landedUnitCost({ unitPrice: 7, packSize: 10, shipping: SHIPPING_ESTIMATE }),
    );
  });
});

describe('buildSavingsRec', () => {
  it('skips when no offer', () => {
    expect(buildSavingsRec(item(), null)).toEqual({ skip: true, reason: expect.any(String) });
  });

  it('skips when vendor name is empty', () => {
    expect(buildSavingsRec(item(), offer({ vendorName: '  ' })).skip).toBe(true);
  });

  it('skips when unit price is invalid (hard limit: never fabricate)', () => {
    expect(buildSavingsRec(item(), offer({ unitPrice: 0 })).skip).toBe(true);
    expect(buildSavingsRec(item(), offer({ unitPrice: -3 })).skip).toBe(true);
  });

  it('skips when there is no baseline to compare against', () => {
    const res = buildSavingsRec(
      item({ currentUnitPrice: null }),
      offer({ prevailingUnitPrice: null }),
    );
    expect(res.skip).toBe(true);
  });

  it('creates a rec when savings are positive vs the current price', () => {
    const res = buildSavingsRec(
      item({ currentUnitPrice: 10 }),
      offer({ unitPrice: 7, shipping: 0 }),
    );
    expect(res.skip).toBe(false);
    if (res.skip) return;
    expect(res.args.p_current_unit_price).toBe(10);
    expect(res.args.p_unit_price).toBe(7);
    expect(res.args.p_landed_cost).toBe(7); // unit*pack + shipping
    expect(res.args.p_est_annual_savings).toBeNull(); // urgency/burn out of scope in v0
    expect(res.args.p_shipping_impact.shipping_estimated).toBe(false);
    expect(res.args.p_why).toContain('your current');
  });

  it('estimates shipping conservatively and skips when the estimate erases savings', () => {
    // current 10, unit 7, pack 1, shipping unknown -> +5 estimate -> 12/unit -> no saving
    const res = buildSavingsRec(
      item({ currentUnitPrice: 10 }),
      offer({ shipping: null, packSize: 1 }),
    );
    expect(res.skip).toBe(true);
  });

  it('amortizes estimated shipping over the pack and flags it', () => {
    // current 10, unit 7, pack 10, shipping unknown -> +5/10 = 7.5/unit -> saves 2.5
    const res = buildSavingsRec(
      item({ currentUnitPrice: 10 }),
      offer({ shipping: null, packSize: 10, unitPrice: 7 }),
    );
    expect(res.skip).toBe(false);
    if (res.skip) return;
    expect(res.args.p_shipping).toBe(SHIPPING_ESTIMATE);
    expect(res.args.p_shipping_impact.shipping_estimated).toBe(true);
    expect(res.args.p_landed_cost).toBe(75); // 7*10 + 5
  });

  it('suppresses an implausible >=90% "saving" (likely a per-box vs per-piece unit mismatch)', () => {
    // baseline is a per-box price ($10) but the researched offer is per-piece
    // ($0.10 x 100): naively that's a 99% "saving" — a unit error, not a deal.
    const res = buildSavingsRec(
      item({ currentUnitPrice: 10 }),
      offer({ unitPrice: 0.1, packSize: 100, shipping: 0 }),
    );
    expect(res.skip).toBe(true);
    if (!res.skip) return;
    expect(res.reason).toMatch(/unit/i);
  });

  it('falls back to researched prevailing price when no current price is known', () => {
    const res = buildSavingsRec(
      item({ currentUnitPrice: null }),
      offer({ unitPrice: 7, shipping: 0, prevailingUnitPrice: 9 }),
    );
    expect(res.skip).toBe(false);
    if (res.skip) return;
    expect(res.args.p_current_unit_price).toBeNull();
    expect(res.args.p_why).toContain('typical market');
  });
});

describe('buildSavingsRec — v1 opts', () => {
  it('populates est_annual_savings when burnRate is provided', () => {
    const res = buildSavingsRec(
      item({ currentUnitPrice: 10 }),
      offer({ unitPrice: 7, shipping: 0 }),
      { burnRate: 1 },
    );
    expect(res.skip).toBe(false);
    if (res.skip) return;
    // savings = 10 - 7 = 3/unit. annual = 3 * 365 * 1 = 1095
    expect(res.args.p_est_annual_savings).toBeCloseTo(1095);
  });

  it('leaves est_annual_savings null when burnRate is 0', () => {
    const res = buildSavingsRec(
      item({ currentUnitPrice: 10 }),
      offer({ unitPrice: 7, shipping: 0 }),
      { burnRate: 0 },
    );
    if (res.skip) return;
    expect(res.args.p_est_annual_savings).toBeNull();
  });

  it('passes urgency and days when provided', () => {
    const urgency: UrgencyResult = { urgency: 'high', daysUntilStockout: 5 };
    const res = buildSavingsRec(
      item({ currentUnitPrice: 10 }),
      offer({ unitPrice: 7, shipping: 0 }),
      { urgency },
    );
    if (res.skip) return;
    expect(res.args.p_urgency_level).toBe('high');
    expect(res.args.p_days_until_stockout).toBe(5);
  });

  it('uses exact_match kind by default', () => {
    const res = buildSavingsRec(item(), offer({ unitPrice: 7, shipping: 0 }));
    if (res.skip) return;
    expect(res.args.p_kind).toBe('exact_match');
  });

  it('passes kind = equivalent when specified', () => {
    const res = buildSavingsRec(
      item({ currentUnitPrice: 10 }),
      offer({ unitPrice: 7, shipping: 0 }),
      { kind: 'equivalent' },
    );
    if (res.skip) return;
    expect(res.args.p_kind).toBe('equivalent');
  });
});
