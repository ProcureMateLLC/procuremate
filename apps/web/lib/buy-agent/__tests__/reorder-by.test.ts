import { describe, expect, it } from 'vitest';
import type { QuantityChange } from '../burn-rate';
import type { VendorScorecard } from '@/lib/vendor-universe/scorecard';
import {
  REORDER_BY_BUFFER_DAYS,
  REORDER_BY_WINDOW_DAYS,
  describeReorderBy,
  earliestDatedPlanByProduct,
  planReorderBy,
  reorderByKey,
  type DatedReorderByPlan,
  type ReorderByInput,
  type ReorderByPlan,
} from '../reorder-by';

// Wednesday, 2026-09-23.
const NOW = new Date('2026-09-23T15:00:00.000Z');
const DAY_MS = 86_400_000;

describe('arrival-aware coverage (PM-662)', () => {
  const arrival = (day: number) => new Date(NOW.getTime() + day * DAY_MS).toISOString();
  const cable = () =>
    input({
      onHand: 20,
      consumption: uses(6, 120),
      shortfallUnits: 40,
      lead: { scorecard: null, vendorLeadDays: 5, category: null },
      asOf: NOW.toISOString(),
    });

  it('keeps the cable baseline: ten days supply, order in three days, forty units', () => {
    const plan = planReorderBy(cable());
    expect(plan).toMatchObject({
      status: 'dated',
      daysUntilOrder: 3,
      suggested: { units: 40 },
      evidence: { daysLeft: 10 },
    });
  });
  it('does not let a day-20 delivery hide the day-10 shortage', () => {
    const plan = planReorderBy({
      ...cable(),
      incoming: [{ id: 'later', expectedQty: 100, arrivalAt: arrival(20), status: 'purchased' }],
    });
    expect(plan).toMatchObject({ status: 'dated', daysUntilOrder: 3, evidence: { daysLeft: 10 } });
  });
  it('adds an on-time delivery only from its arrival and still stops before a later one', () => {
    const plan = planReorderBy({
      ...cable(),
      incoming: [
        { id: 'late', expectedQty: 100, arrivalAt: arrival(20), status: 'purchased' },
        { id: 'early', expectedQty: 10, arrivalAt: arrival(5), status: 'awaiting_receipt' },
      ],
    });
    expect(plan).toMatchObject({ status: 'dated', daysUntilOrder: 8, evidence: { daysLeft: 15 } });
  });
  it('can receive exactly at depletion, without an earlier unmet demand', () => {
    const plan = planReorderBy({
      ...cable(),
      incoming: [{ id: 'exact', expectedQty: 20, arrivalAt: arrival(10), status: 'purchased' }],
    });
    expect(plan.evidence.daysLeft).toBe(20);
  });
  it.each(['cancelled', 'received', 'approved'] as const)('never projects a %s order', (status) => {
    const plan = planReorderBy({
      ...cable(),
      incoming: [{ id: 'excluded', expectedQty: 100, arrivalAt: arrival(5), status }],
    });
    expect(plan.evidence.daysLeft).toBe(10);
  });
  it.each([null, 'not-a-date', '2026-10-01', arrival(-1)])(
    'does not invent availability from unknown or overdue ETA %s',
    (arrivalAt) => {
      expect(
        planReorderBy({
          ...cable(),
          incoming: [{ expectedQty: 100, arrivalAt, status: 'purchased' }],
        }).evidence.daysLeft,
      ).toBe(10);
    },
  );
  it('does not multiply one receipt when its evidence is repeated', () => {
    const order = {
      id: 'one',
      expectedQty: 10,
      arrivalAt: arrival(5),
      status: 'purchased' as const,
    };
    expect(planReorderBy({ ...cable(), incoming: [order, order] }).evidence.daysLeft).toBe(15);
  });
  it('holds conflicting versions of one incoming receipt', () => {
    const order = {
      id: 'one',
      expectedQty: 10,
      arrivalAt: arrival(5),
      status: 'purchased' as const,
    };
    expect(
      planReorderBy({ ...cable(), incoming: [order, { ...order, expectedQty: 100 }] }).evidence
        .daysLeft,
    ).toBe(10);
  });
  it('preserves the first shortage for arbitrary later arrivals', () => {
    for (let day = 11; day <= 40; day += 3) {
      expect(
        planReorderBy({
          ...cable(),
          incoming: [{ expectedQty: day * 20, arrivalAt: arrival(day), status: 'purchased' }],
        }).evidence.daysLeft,
      ).toBe(10);
    }
  });
});

/** `count` whole-unit uses spread over the window that together total `total` units. */
function uses(count: number, total: number): QuantityChange[] {
  const base = Math.floor(total / count);
  const extra = total - base * count;
  return Array.from({ length: count }, (_, n) => ({
    quantityDelta: -(base + (n < extra ? 1 : 0)),
    createdAt: new Date(NOW.getTime() - (n + 1) * DAY_MS),
  }));
}

function scorecard(overrides: Partial<VendorScorecard>): VendorScorecard {
  return {
    orders: 3,
    fillRate: 1,
    onTimePct: 1,
    avgCycleDays: 4.2,
    shortCount: 0,
    overCount: 0,
    matchCount: 3,
    confidence: 'medium',
    ...overrides,
  };
}

function input(overrides: Partial<ReorderByInput> = {}): ReorderByInput {
  return {
    buildingId: 'b1',
    buildingName: 'Main building',
    productKey: 'p1',
    productName: 'Gloves',
    consumption: uses(18, 120),
    onHand: 24,
    asOf: NOW.toISOString(),
    incoming: [],
    lead: { scorecard: null, vendorLeadDays: 5, category: null },
    shortfallUnits: null,
    hasTarget: true,
    packSize: 1,
    ...overrides,
  };
}

function dated(plan: ReorderByPlan): DatedReorderByPlan {
  if (plan.status !== 'dated') throw new Error(`expected a dated plan, got ${plan.status}`);
  return plan;
}

describe('reorder-by constants', () => {
  it('uses the 60-day usage window and a 2-day buffer', () => {
    expect(REORDER_BY_WINDOW_DAYS).toBe(60);
    expect(REORDER_BY_BUFFER_DAYS).toBe(2);
  });

  it('keys a plan by building and product', () => {
    expect(reorderByKey('b1', 'p1')).toBe('b1 p1');
  });
});

describe('planReorderBy', () => {
  it('dates the approved example: 2 a day, 24 on hand, 5 days delivery → order in 5 days', () => {
    const plan = dated(planReorderBy(input()));

    expect(plan.evidence).toMatchObject({
      windowDays: 60,
      sampleCount: 18,
      unitsPerWeek: 14,
      onHand: 24,
      incomingUnits: 0,
      incomingOrders: 0,
      incomingUnknownQty: 0,
      leadDays: 5,
      leadSource: 'vendor',
      bufferDays: 2,
      daysLeft: 12,
    });
    expect(plan.daysUntilOrder).toBe(5);
    expect(plan.confidence).toBe('medium');
    expect(plan.nextAction).toBeNull();
    expect(plan).toMatchObject({
      buildingId: 'b1',
      buildingName: 'Main building',
      productKey: 'p1',
      productName: 'Gloves',
    });
  });

  it.each([
    [0, true, 'check_prices'],
    [0, false, 'set_target'],
    [2, true, 'check_prices'],
    [2, false, 'set_target'],
  ] as const)(
    'never invents a date from %i recorded uses (target set: %s)',
    (count, hasTarget, next) => {
      const plan = planReorderBy(
        input({ consumption: count === 0 ? [] : uses(count, 10), hasTarget }),
      );

      expect(plan.status).toBe('insufficient_history');
      expect(plan.nextAction).toBe(next);
      expect(plan.evidence.daysLeft).toBeNull();
      expect(plan.evidence.unitsPerWeek).toBeNull();
      expect(plan.evidence.sampleCount).toBe(count);
      expect('daysUntilOrder' in plan).toBe(false);
    },
  );

  it('lets an order with a known quantity push the date later', () => {
    const plan = dated(
      planReorderBy(
        input({
          incoming: [
            {
              expectedQty: 10,
              status: 'purchased',
              arrivalAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
            },
          ],
        }),
      ),
    );

    expect(plan.evidence.daysLeft).toBe(17);
    expect(plan.daysUntilOrder).toBe(10);
    expect(plan.evidence).toMatchObject({
      incomingUnits: 10,
      incomingOrders: 1,
      incomingUnknownQty: 0,
    });
  });

  it('counts an order with no recorded quantity but never lets it move the date', () => {
    const plan = dated(planReorderBy(input({ incoming: [{ expectedQty: null }] })));

    expect(plan.evidence.daysLeft).toBe(12);
    expect(plan.daysUntilOrder).toBe(5);
    expect(plan.evidence).toMatchObject({
      incomingUnits: 0,
      incomingOrders: 1,
      incomingUnknownQty: 1,
    });
  });

  it('says order today when the date has already passed', () => {
    const plan = dated(planReorderBy(input({ onHand: 4 })));

    expect(plan.evidence.daysLeft).toBe(2);
    expect(plan.daysUntilOrder).toBe(0);
    const view = describeReorderBy(plan);
    expect(view.when).toBe('today');
    expect(view.headline).toBe('Order today');
    expect(view.orderToday).toBe(true);
  });

  it('does not lose a day to float division', () => {
    // 23 units over 60 days; 23 on hand is exactly 60 days, though 23 / (23 / 60)
    // is 59.999… in floating point.
    const plan = dated(planReorderBy(input({ consumption: uses(10, 23), onHand: 23 })));
    expect(plan.evidence.daysLeft).toBe(60);
  });

  it('preserves a negative count as a verification problem, never a fabricated zero', () => {
    const plan = planReorderBy(input({ onHand: -7 }));
    expect(plan.status).toBe('insufficient_history');
    expect(plan.evidence.onHand).toBe(-7);
    expect(plan.evidence.daysLeft).toBeNull();
    expect(describeReorderBy(plan).headline).toBe('Verify the count before planning');
  });

  describe('delivery time', () => {
    it('uses the measured time, rounded up, once the store has 3+ received orders', () => {
      const plan = dated(
        planReorderBy(
          input({ lead: { scorecard: scorecard({}), vendorLeadDays: 9, category: null } }),
        ),
      );
      expect(plan.evidence.leadDays).toBe(5);
      expect(plan.evidence.leadSource).toBe('measured');
    });

    it('falls back to the store setting when the measurement is too thin', () => {
      const plan = dated(
        planReorderBy(
          input({
            lead: {
              scorecard: scorecard({ orders: 2, confidence: 'low' }),
              vendorLeadDays: 9,
              category: null,
            },
          }),
        ),
      );
      expect(plan.evidence.leadDays).toBe(9);
      expect(plan.evidence.leadSource).toBe('vendor');
    });

    it('falls back to the typical time for the kind of item without a store', () => {
      const pharmacy = dated(
        planReorderBy(
          input({ lead: { scorecard: null, vendorLeadDays: null, category: 'pharmacy' } }),
        ),
      );
      expect(pharmacy.evidence.leadDays).toBe(7);
      expect(pharmacy.evidence.leadSource).toBe('category');

      const other = dated(
        planReorderBy(input({ lead: { scorecard: null, vendorLeadDays: null, category: null } })),
      );
      expect(other.evidence.leadDays).toBe(3);
      expect(other.evidence.leadSource).toBe('category');
    });
  });

  describe('confidence', () => {
    it('is low with fewer than 8 recorded uses', () => {
      expect(dated(planReorderBy(input({ consumption: uses(7, 120) }))).confidence).toBe('low');
    });

    it('is medium with 8+ uses and an assumed delivery time', () => {
      expect(dated(planReorderBy(input({ consumption: uses(8, 120) }))).confidence).toBe('medium');
    });

    it('is high with 8+ uses and a measured delivery time', () => {
      const plan = dated(
        planReorderBy(
          input({
            consumption: uses(8, 120),
            lead: { scorecard: scorecard({}), vendorLeadDays: null, category: null },
          }),
        ),
      );
      expect(plan.confidence).toBe('high');
    });
  });

  describe('suggested quantity', () => {
    it('rounds the shortfall up to whole packs', () => {
      const plan = planReorderBy(input({ shortfallUnits: 40, packSize: 24 }));
      expect(plan.suggested).toEqual({ packs: 2, packSize: 24, units: 48 });
    });

    it('suggests the units themselves for an item sold singly', () => {
      const plan = planReorderBy(input({ shortfallUnits: 40, packSize: 1 }));
      expect(plan.suggested).toEqual({ packs: 40, packSize: 1, units: 40 });
    });

    it('suggests nothing without a shortfall', () => {
      expect(planReorderBy(input({ shortfallUnits: null })).suggested).toBeNull();
      expect(planReorderBy(input({ shortfallUnits: 0, packSize: 24 })).suggested).toBeNull();
    });

    it('suggests nothing, and asks for a target, when no target is set', () => {
      const plan = planReorderBy(input({ shortfallUnits: 40, hasTarget: false }));
      expect(plan.suggested).toBeNull();
      expect(plan.nextAction).toBe('set_target');
    });
  });
});

describe('earliestDatedPlanByProduct', () => {
  it('picks the soonest date per product and ignores products without one', () => {
    const later = planReorderBy(input({ buildingId: 'b1', onHand: 40 }));
    const sooner = planReorderBy(input({ buildingId: 'b2', onHand: 20 }));
    const undated = planReorderBy(input({ buildingId: 'b3', consumption: [] }));
    const lonely = planReorderBy(input({ productKey: 'p2', consumption: uses(2, 4) }));

    const earliest = earliestDatedPlanByProduct([later, sooner, undated, lonely]);

    expect(earliest.get('p1')?.buildingId).toBe('b2');
    expect(earliest.has('p2')).toBe(false);
    expect(earliest.size).toBe(1);
  });

  // Both are "order today" (the date clamps at today), so the card and Compare
  // stores must agree on the one that runs out first, whatever order they come in.
  it('breaks a tie on the building that runs out first', () => {
    const soon = planReorderBy(input({ buildingId: 'b1', onHand: 6 }));
    const sooner = planReorderBy(input({ buildingId: 'b2', onHand: 2 }));
    expect(dated(soon).daysUntilOrder).toBe(0);
    expect(dated(sooner).daysUntilOrder).toBe(0);

    expect(earliestDatedPlanByProduct([soon, sooner]).get('p1')?.buildingId).toBe('b2');
    expect(earliestDatedPlanByProduct([sooner, soon]).get('p1')?.buildingId).toBe('b2');
  });
});

describe('describeReorderBy', () => {
  it('does not present an unknown count or suggested quantity as a verified zero', () => {
    const view = describeReorderBy(
      planReorderBy(input({ stockReady: false, onHand: 0, shortfallUnits: 40 })),
    );
    expect(view.rows.find((row) => row.label === 'On hand')?.value).toBe(
      'Not verified — check the count',
    );
    expect(view.rows.some((row) => row.label === 'Suggested quantity')).toBe(false);
    expect(view.orderToday).toBe(false);
  });
  function planFor(daysUntilOrder: number, overrides: Partial<ReorderByInput> = {}) {
    // 2 a day with 5 days delivery: on hand = 2 × (days + 5 + 2).
    return dated(planReorderBy(input({ onHand: 2 * (daysUntilOrder + 7), ...overrides })));
  }

  it('counts the days in plain words', () => {
    expect(describeReorderBy(planFor(0)).when).toBe('today');
    expect(describeReorderBy(planFor(1)).when).toBe('by tomorrow');
    expect(describeReorderBy(planFor(2)).when).toBe('in 2 days');
    expect(describeReorderBy(planFor(6)).when).toBe('in 6 days');
    expect(describeReorderBy(planFor(7)).when).toBe('in 7 days');
    expect(describeReorderBy(planFor(19)).headline).toBe('Order in 19 days');
    expect(describeReorderBy(planFor(19)).orderToday).toBe(false);
  });

  it('explains the approved example', () => {
    const view = describeReorderBy(planReorderBy(input()));

    expect(view.when).toBe('in 5 days');
    expect(view.headline).toBe('Order in 5 days');
    expect(view.summary).toBe('About 12 days left. Delivery takes about 5 days.');
    expect(view.detail).toBe(
      'At this pace, your stock lasts about 12 days. Allow 5 days for delivery and 2 extra days as a buffer.',
    );
    expect(view.rows).toEqual([
      { label: 'Building', value: 'Main building' },
      { label: 'Typical usage', value: '14 units/week' },
      { label: 'On hand', value: '24 units' },
      { label: 'Usage window', value: 'Last 60 days · 18 recorded uses' },
      { label: 'Delivery estimate', value: '5 days · assumed' },
      { label: 'Already on the way', value: 'No open orders' },
    ]);
    expect(view.footnote).toBe(
      "This is an estimate. We'll update it when your counts, usage or delivery information changes.",
    );
    expect(view.nextAction).toBeNull();
    // Days left is read from the plan's evidence (loadItemDaysOfStockLeft), not the words.
    expect(view).not.toHaveProperty('daysLeft');
  });

  it('mentions what is on the way when it lengthens the date', () => {
    const view = describeReorderBy(
      planReorderBy(
        input({
          incoming: [
            {
              expectedQty: 10,
              status: 'purchased',
              arrivalAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
            },
          ],
        }),
      ),
    );
    expect(view.detail).toBe(
      'At this pace, your stock and what is on the way lasts about 17 days. Allow 5 days for delivery and 2 extra days as a buffer.',
    );
  });

  it.each([
    [[{ expectedQty: 10 }], '1 order · 10 units'],
    [[{ expectedQty: 10 }, { expectedQty: 14 }], '2 orders · 24 units'],
    [[{ expectedQty: null }], '1 order on the way — quantity not recorded'],
    [[{ expectedQty: null }, { expectedQty: null }], '2 orders on the way — quantity not recorded'],
    [
      [{ expectedQty: 10 }, { expectedQty: null }],
      '2 orders · 10 units, 1 with quantity not recorded',
    ],
  ])('never hides an order on the way (%j)', (incoming, value) => {
    const view = describeReorderBy(planReorderBy(input({ incoming })));
    expect(view.rows).toContainEqual({ label: 'Already on the way', value });
  });

  // A store's delivery setting is a placeholder default (3) unless someone set
  // it, so an assumed time never claims to be the store's real one.
  it('says only "assumed" unless the time is measured from past orders', () => {
    const measured = describeReorderBy(
      planReorderBy(
        input({ lead: { scorecard: scorecard({}), vendorLeadDays: null, category: null } }),
      ),
    );
    expect(measured.rows).toContainEqual({
      label: 'Delivery estimate',
      value: '5 days · measured from your past orders',
    });

    const store = describeReorderBy(planReorderBy(input()));
    expect(store.rows).toContainEqual({ label: 'Delivery estimate', value: '5 days · assumed' });

    const typical = describeReorderBy(
      planReorderBy(input({ lead: { scorecard: null, vendorLeadDays: null, category: null } })),
    );
    expect(typical.rows).toContainEqual({ label: 'Delivery estimate', value: '3 days · assumed' });

    const oneDay = describeReorderBy(
      planReorderBy(input({ lead: { scorecard: null, vendorLeadDays: 1, category: null } })),
    );
    expect(oneDay.rows).toContainEqual({ label: 'Delivery estimate', value: '1 day · assumed' });
  });

  it('shows the suggested quantity in packs, or asks for a target', () => {
    const packs = describeReorderBy(planReorderBy(input({ shortfallUnits: 40, packSize: 24 })));
    expect(packs.rows.at(-1)).toEqual({
      label: 'Suggested quantity',
      value: '48 units · 2 packs of 24',
    });

    const single = describeReorderBy(planReorderBy(input({ shortfallUnits: 40 })));
    expect(single.rows.at(-1)).toEqual({ label: 'Suggested quantity', value: '40 units' });

    const onePack = describeReorderBy(planReorderBy(input({ shortfallUnits: 5, packSize: 12 })));
    expect(onePack.rows.at(-1)).toEqual({
      label: 'Suggested quantity',
      value: '12 units · 1 pack of 12',
    });

    const noTarget = describeReorderBy(planReorderBy(input({ hasTarget: false })));
    expect(noTarget.rows.at(-1)).toEqual({
      label: 'Suggested quantity',
      value: 'Set a target first',
    });
    expect(noTarget.nextAction).toEqual({ kind: 'set_target', label: 'Set a target' });

    const atTarget = describeReorderBy(planReorderBy(input({ shortfallUnits: 0 })));
    expect(atTarget.rows.some((r) => r.label === 'Suggested quantity')).toBe(false);
  });

  it('says a rough estimate when there are few recorded uses', () => {
    const view = describeReorderBy(planReorderBy(input({ consumption: uses(5, 120) })));
    expect(view.footnote).toBe(
      "This is a rough estimate from limited usage history. We'll update it when your counts, usage or delivery information changes.",
    );
  });

  it('uses the item unit when given one', () => {
    const view = describeReorderBy(planReorderBy(input({ onHand: 1 })), (n) =>
      n === 1 ? 'box' : 'boxes',
    );
    expect(view.rows).toContainEqual({ label: 'On hand', value: '1 box' });
    expect(view.rows).toContainEqual({ label: 'Typical usage', value: '14 boxes/week' });
  });

  it('describes a product without enough history without a date', () => {
    const view = describeReorderBy(planReorderBy(input({ consumption: uses(1, 3) })));

    expect(view.when).toBeNull();
    expect(view.headline).toBe('Not enough usage history yet');
    expect(view.summary).toBeNull();
    expect(view.detail).toBe(
      'A reorder date will appear when there is enough reliable information.',
    );
    expect(view.rows).toEqual([
      { label: 'Building', value: 'Main building' },
      { label: 'On hand', value: '24 units' },
      { label: 'Usage window', value: 'Last 60 days · 1 recorded use' },
      { label: 'Delivery estimate', value: '5 days · assumed' },
      { label: 'Already on the way', value: 'No open orders' },
    ]);
    expect(view.footnote).toBeNull();
    expect(view.nextAction).toEqual({ kind: 'check_prices', label: 'Check prices' });
    expect(view.orderToday).toBe(false);
  });

  it('leaves out the building row when the building has no name', () => {
    const view = describeReorderBy(planReorderBy(input({ buildingName: null })));
    expect(view.rows.some((r) => r.label === 'Building')).toBe(false);
  });

  it('says one day, not one days', () => {
    const view = describeReorderBy(
      planReorderBy(
        input({
          onHand: 2,
          lead: { scorecard: null, vendorLeadDays: 1, category: null },
        }),
      ),
    );
    expect(view.summary).toBe('About 1 day left. Delivery takes about 1 day.');
    expect(view.detail).toBe(
      'At this pace, your stock lasts about 1 day. Allow 1 day for delivery and 2 extra days as a buffer.',
    );
  });

  it('says less than a day when the stock will not last a day', () => {
    const view = describeReorderBy(planReorderBy(input({ onHand: 1 })));
    expect(view.summary).toBe('Less than a day left. Delivery takes about 5 days.');
    expect(view.detail).toBe(
      'At this pace, your stock lasts less than a day. Allow 5 days for delivery and 2 extra days as a buffer.',
    );
  });
});
