import { describe, it, expect } from 'vitest';
import { recIdForLine, toShopCardVM } from '../shop-card-vm';
import type { UnifiedCard } from '../unified-board';
import type { ActiveRecRow } from '@/lib/recommendations/reads';
import type { ReorderByView } from '@/lib/buy-agent/reorder-by';
import { buildOfferSummary } from '../offer-summary';

const baseCard = {
  canonicalKey: 'canon-1',
  itemId: 'item-1',
  displayName: 'Nitrile Gloves',
  category: 'ppe',
  locationCount: 2,
  urgency: 'low',
  estAnnualSavings: null,
  recId: null,
  rec: null,
  found: null,
} as const;

function unified(over: Partial<UnifiedCard['card']>, rest: Partial<UnifiedCard> = {}): UnifiedCard {
  return {
    card: { ...baseCard, state: 'none', ...over },
    restock: null,
    effectiveUrgency: 'low',
    ...rest,
  };
}

describe('toShopCardVM', () => {
  it('keeps the quick-add URL with the offer whose pack price is displayed', () => {
    const rec = { id: 'rec-1', source_url: 'https://old.example/product' } as ActiveRecRow;
    const extra = {
      ...buildOfferSummary([
        {
          vendorId: 'v2',
          vendorName: 'New store',
          landedUnit: 2,
          packSize: 10,
          sourceUrl: 'https://new.example/product',
        },
      ]),
      onHand: 1,
      par: 10,
    };
    const vm = toShopCardVM(
      unified({ state: 'savings', recId: 'rec-1' }),
      new Map([['rec-1', rec]]),
      extra,
    );
    expect(vm.productUrl).toBe('https://new.example/product');
    expect(vm.packPrice).toBe(20);
    expect(vm.bestVendorId).toBe('v2');
  });

  it('never borrows a different seller URL when the cheapest offer has none', () => {
    const u = unified({
      state: 'found',
      found: {
        vendorName: 'Old store',
        unitPrice: 3,
        shipping: 0,
        landedCost: 3,
        sourceUrl: 'https://old.example/product',
      },
    });
    const extra = {
      ...buildOfferSummary([{ vendorId: 'v2', vendorName: 'New store', landedUnit: 2 }]),
      onHand: 1,
      par: 10,
    };
    expect(toShopCardVM(u, new Map(), extra).productUrl).toBeNull();
  });

  it('maps a savings card to Approve wiring with rec fields', () => {
    const rec = {
      id: 'rec-1',
      verdict: 'APPROVE',
      why: 'Cheaper vendor found',
      suggested_landed_cost: 4.5,
      est_annual_savings: 90,
      suggested_vendor: { name: 'ShopA', tier: null, website: null },
    } as unknown as ActiveRecRow;
    const u = unified(
      { state: 'savings', recId: 'rec-1', estAnnualSavings: 90 },
      { effectiveUrgency: 'high' },
    );
    const vm = toShopCardVM(u, new Map([['rec-1', rec]]));
    expect(vm).toMatchObject({
      key: 'canon-1',
      itemId: 'item-1',
      // PM-430: rec urgency is not item health — a savings card that is not
      // short of par renders healthy.
      urgency: 'low',
      priceMin: 4.5,
      bestStore: 'ShopA',
      savings: 90,
      recId: 'rec-1',
      verdict: 'APPROVE',
      why: 'Cheaper vendor found',
    });
  });

  it('maps a found card to its verified price + product url, no rec', () => {
    const u = unified({
      state: 'found',
      found: {
        vendorName: 'ShopB',
        unitPrice: 2,
        shipping: 0,
        landedCost: 2,
        sourceUrl: 'https://shopb.example/p',
      },
    });
    const vm = toShopCardVM(u, new Map());
    expect(vm.priceMin).toBe(2);
    expect(vm.bestStore).toBe('ShopB');
    expect(vm.productUrl).toBe('https://shopb.example/p');
    expect(vm.recId).toBeNull();
  });

  it('gives a savings card the rec’s product URL (card.found is null in that state)', () => {
    const rec = {
      id: 'rec-1',
      verdict: 'APPROVE',
      why: 'Cheaper vendor found',
      suggested_landed_cost: 4.5,
      est_annual_savings: 90,
      suggested_vendor: { name: 'ShopA', tier: null, website: null },
      source_url: 'https://shopa.example/product',
    } as unknown as ActiveRecRow;
    const u = unified({ state: 'savings', recId: 'rec-1' });
    const vm = toShopCardVM(u, new Map([['rec-1', rec]]));
    expect(vm.productUrl).toBe('https://shopa.example/product');
  });

  it('never emits an unvalidated rec URL', () => {
    const rec = {
      id: 'rec-1',
      verdict: 'APPROVE',
      why: 'x',
      suggested_landed_cost: 1,
      est_annual_savings: 1,
      suggested_vendor: null,
      source_url: 'javascript:alert(1)',
    } as unknown as ActiveRecRow;
    const u = unified({ state: 'savings', recId: 'rec-1' });
    expect(toShopCardVM(u, new Map([['rec-1', rec]])).productUrl).toBeNull();
  });

  it('falls back to the loaded offer URL when neither found nor rec has one', () => {
    const u = unified({ state: 'none' });
    const vm = toShopCardVM(u, new Map(), {
      onHand: 3,
      par: 5,
      hasVendors: true,
      storeCount: 1,
      min: 2,
      bestVendor: 'ShopC',
      bestVendorId: 'c',
      bestNeedsVerification: false,
      bestIsLowest: true,
      bestPackSize: 1,
      bestPackPrice: 2,

      bestUrl: 'https://shopc.example/p',
      bestImageUrl: null,
    });
    expect(vm.productUrl).toBe('https://shopc.example/p');
    expect(vm.imageUrl).toBeNull();
  });

  it('carries the saved retailer photo to the card (PM-520), never an unsafe one', () => {
    const extra = {
      onHand: 3,
      par: 5,
      hasVendors: true,
      storeCount: 1,
      min: 2,
      bestVendor: 'Target',
      bestVendorId: 't',
      bestNeedsVerification: false,
      bestIsLowest: true,
      bestPackSize: 1,
      bestPackPrice: 2,
      bestUrl: 'https://www.target.com/p/x/-/A-1',
      bestImageUrl: 'https://target.scene7.com/is/image/Target/GUEST_abc',
    };
    expect(toShopCardVM(unified({ state: 'none' }), new Map(), extra).imageUrl).toBe(
      'https://target.scene7.com/is/image/Target/GUEST_abc',
    );
    expect(
      toShopCardVM(unified({ state: 'none' }), new Map(), {
        ...extra,
        bestImageUrl: 'javascript:alert(1)',
      }).imageUrl,
    ).toBeNull();
    expect(toShopCardVM(unified({ state: 'none' }), new Map()).imageUrl).toBeNull();
  });

  it('carries the product’s reorder-by date to the card, and none when it has no date', () => {
    const view: ReorderByView = {
      when: 'in 5 days',
      headline: 'Order in 5 days',
      summary: 'About 12 days left. Delivery takes about 5 days.',
      detail: 'At this pace, your stock lasts about 12 days.',
      rows: [{ label: 'On hand', value: '24 units' }],
      footnote: null,
      nextAction: null,
      orderToday: false,
    };
    expect(toShopCardVM(unified({ state: 'none' }), new Map(), undefined, view).reorderBy).toBe(
      view,
    );
    expect(toShopCardVM(unified({ state: 'none' }), new Map()).reorderBy).toBeNull();
  });

  it('carries below-par shortfall and empty-room flag', () => {
    const u = unified(
      { state: 'none' },
      { restock: { totalBuyQty: 6, buys: [], worstOnhand: 0 }, effectiveUrgency: 'critical' },
    );
    const vm = toShopCardVM(u, new Map());
    expect(vm.belowPar).toBe(6);
    expect(vm.urgency).toBe('critical');
  });
});

describe('recIdForLine', () => {
  it('carries the recommendation only when the line buys from the store it suggests', () => {
    const rec = { id: 'rec-1', suggested_vendor_id: 'v-rec' } as ActiveRecRow;
    const vm = toShopCardVM(
      unified({ state: 'savings', recId: 'rec-1' }),
      new Map([['rec-1', rec]]),
    );
    expect(vm.recVendorId).toBe('v-rec');
    expect(recIdForLine(vm, 'v-rec')).toBe('rec-1');
    // Bought elsewhere: no rec, so the order line itself is recorded as the
    // purchase and Past orders shows the store and price actually paid.
    expect(recIdForLine(vm, 'v-other')).toBeNull();
    expect(recIdForLine(vm, '')).toBeNull();
  });

  it('carries nothing for a card with no recommendation', () => {
    const vm = toShopCardVM(unified({ state: 'none' }), new Map());
    expect(vm.recVendorId).toBeNull();
    expect(recIdForLine(vm, 'v-any')).toBeNull();
  });
});
