import { describe, it, expect } from 'vitest';
import { buildRecDecision } from '../rec-decision';
import type { ShopCardVM } from '../shop-card-vm';

function vm(over: Partial<ShopCardVM> = {}): ShopCardVM {
  return {
    key: 'canon-1',
    itemId: 'item-1',
    displayName: 'Nitrile Gloves',
    category: 'ppe',
    urgency: 'low',
    savings: null,
    productUrl: null,
    belowPar: 0,
    recId: 'rec-1',
    recVendorId: null,
    verdict: 'BUY_NOW',
    why: 'Uline is $1.10/unit cheaper than your current vendor.',
    onHand: 4,
    par: 10,
    hasVendors: true,
    storeCount: 3,
    priceMin: 4.2,
    bestStore: 'Uline',
    bestVendorId: 'v-1',
    bestNeedsVerification: false,
    bestIsLowest: true,
    packSize: 1,
    packPrice: 2,
    reorderBy: null,
    ...over,
  };
}

describe('buildRecDecision', () => {
  it('returns null when the card is not backed by a recommendation', () => {
    expect(buildRecDecision(vm({ recId: null, verdict: null, why: null }))).toBeNull();
  });

  it('maps the verdict through the shared VERDICT_DISPLAY table', () => {
    const d = buildRecDecision(vm({ verdict: 'BUY_NOW' }));
    expect(d).not.toBeNull();
    expect(d!.primaryAction).toBe('Approve');
  });

  it('asks for Review rather than Approve when the verdict demands a human', () => {
    const d = buildRecDecision(vm({ verdict: 'MANUAL_REVIEW_REQUIRED' }));
    expect(d!.primaryAction).toBe('Review');
  });

  it('still renders a decision when the rec carries no verdict', () => {
    const d = buildRecDecision(vm({ verdict: null }));
    expect(d).not.toBeNull();
    expect(d!.primaryAction).toBe('Approve');
  });

  it('formats estimated annual savings with thousands separators', () => {
    expect(buildRecDecision(vm({ savings: 1240 }))!.savingsLine).toBe('Saves about $1,240/yr');
  });

  it('omits the savings line when savings are absent or not positive', () => {
    expect(buildRecDecision(vm({ savings: null }))!.savingsLine).toBeNull();
    expect(buildRecDecision(vm({ savings: 0 }))!.savingsLine).toBeNull();
    expect(buildRecDecision(vm({ savings: -5 }))!.savingsLine).toBeNull();
  });

  it('passes Argus reasoning through verbatim', () => {
    const d = buildRecDecision(vm({ why: 'Pack size is 2x cheaper per unit.' }));
    expect(d!.why).toBe('Pack size is 2x cheaper per unit.');
    expect(d!.recId).toBe('rec-1');
  });
});
