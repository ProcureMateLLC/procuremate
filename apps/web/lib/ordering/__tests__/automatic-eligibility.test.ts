import { describe, expect, it } from 'vitest';
import { evaluateAutomaticOrder } from '../automatic-eligibility';
import { automaticInputFixture, policyIds } from './automatic-policy-fixture';

describe('automatic policy eligibility (explicit P22/P33/P36 test doubles)', () => {
  it('allows bounded exact packs without a per-order click, but does not reserve or dispatch', () => {
    const input = automaticInputFixture(),
      before = structuredClone(input);
    const result = evaluateAutomaticOrder(input);
    expect(result).toMatchObject({
      decision: 'allow',
      requiresPerOrderConfirmation: false,
      policyRevision: 2,
      candidate: {
        requiredUnits: '13',
        packs: '2',
        suppliedUnits: '24',
        destinationId: policyIds.destination,
        maximumExposure: { amountMinor: '2600', currency: 'USD', exponent: 2 },
        stockSnapshotId: 'stock-1',
        exposureSnapshotId: 'exposure-1',
      },
    });
    expect(input).toEqual(before);
  });
  it('recommend mode always retains per-order confirmation', () => {
    const input = automaticInputFixture();
    input.policy.mode = 'recommend';
    expect(evaluateAutomaticOrder(input)).toMatchObject({
      decision: 'review',
      requiresPerOrderConfirmation: true,
    });
  });
  it.each<[string, (i: ReturnType<typeof automaticInputFixture>) => void, string]>([
    [
      'off',
      (i) => {
        i.policy.mode = 'off';
      },
      'policy_off',
    ],
    [
      'foreign policy',
      (i) => {
        i.organizationId = policyIds.actor;
      },
      'organization_mismatch',
    ],
    [
      'old revision',
      (i) => {
        i.expectedRevision = 1;
      },
      'policy_changed',
    ],
    [
      'missing consent',
      (i) => {
        i.policy.authorizedBy = null;
      },
      'operator_authorization_missing',
    ],
    [
      'staff',
      (i) => {
        i.authority.role = 'staff';
      },
      'authority_or_binding_unverified',
    ],
    [
      'removed actor',
      (i) => {
        i.authority.active = false;
      },
      'authority_or_binding_unverified',
    ],
    [
      'changed address/account',
      (i) => {
        i.authority.binding = 'b'.repeat(64);
      },
      'authority_or_binding_unverified',
    ],
    [
      'stale authority',
      (i) => {
        i.authority.asOf = '2026-10-26T11:58:59Z';
      },
      'authority_or_binding_unverified',
    ],
    [
      'foreign stock',
      (i) => {
        i.stock.organizationId = policyIds.actor;
      },
      'stock_scope_or_units_mismatch',
    ],
    [
      'variant mismatch',
      (i) => {
        i.stock.variant = '1m-black';
      },
      'stock_scope_or_units_mismatch',
    ],
    [
      'unit mismatch',
      (i) => {
        i.stock.baseUnit = 'box';
      },
      'stock_scope_or_units_mismatch',
    ],
    [
      'stale stock',
      (i) => {
        i.stock.asOf = '2026-10-25T12:00:00Z';
      },
      'stock_stale_or_conflicting',
    ],
    [
      'future stock',
      (i) => {
        i.stock.asOf = '2026-10-27T12:00:00Z';
      },
      'stock_stale_or_conflicting',
    ],
    [
      'uncommitted stock',
      (i) => {
        i.stock.committed = false;
      },
      'stock_stale_or_conflicting',
    ],
    [
      'incomplete orders',
      (i) => {
        i.stock.complete = false;
      },
      'stock_stale_or_conflicting',
    ],
    [
      'conflicts',
      (i) => {
        i.stock.conflicts = ['count'];
      },
      'stock_stale_or_conflicting',
    ],
    [
      'uncertain cycle',
      (i) => {
        i.stock.cycleState = 'uncertain';
      },
      'cycle_already_claimed_or_uncertain',
    ],
    [
      'claimed cycle',
      (i) => {
        i.stock.cycleState = 'claimed';
      },
      'cycle_already_claimed_or_uncertain',
    ],
    [
      'move first',
      (i) => {
        i.stock.verdict = 'move';
      },
      'move_available',
    ],
    [
      'different plan snapshot',
      (i) => {
        i.planStockSnapshotId = 'stock-old';
      },
      'plan_snapshot_mismatch',
    ],
    [
      'not due',
      (i) => {
        i.plan.daysUntilOrder = 1;
      },
      'not_due',
    ],
    [
      'missing coverage',
      (i) => {
        i.plan.evidence.usage = undefined;
      },
      'reorder_timing_unverified',
    ],
    [
      'unknown pack',
      (i) => {
        i.offer.conversion = null;
      },
      'delivered_quote_unverified',
    ],
    [
      'wrong quote variant',
      (i) => {
        i.offer.variant = 'other';
      },
      'delivered_quote_unverified',
    ],
    [
      'wrong destination',
      (i) => {
        i.offer.destinationId = policyIds.org;
      },
      'delivered_quote_unverified',
    ],
    [
      'unknown tax',
      (i) => {
        i.offer.costs.tax.state = 'unknown';
      },
      'delivered_quote_unverified',
    ],
    [
      'wrong seller',
      (i) => {
        i.offer.sellerId = 'unapproved';
      },
      'seller_not_authorized',
    ],
    [
      'unbounded ceiling',
      (i) => {
        i.executionQuote.allCostsBounded = false;
      },
      'executable_ceiling_unverified',
    ],
    [
      'wrong payer',
      (i) => {
        i.executionQuote.payerConnectionId = policyIds.actor;
      },
      'executable_ceiling_unverified',
    ],
    [
      'wrong ceiling currency',
      (i) => {
        i.executionQuote.currency = 'EUR';
      },
      'executable_ceiling_unverified',
    ],
    [
      'low ceiling',
      (i) => {
        i.executionQuote.maximumExposureMinor = '2400';
      },
      'executable_ceiling_unverified',
    ],
    [
      'pack cap',
      (i) => {
        i.policy.config.rules[0]!.maxPacks = '1';
      },
      'pack_cap_exceeded',
    ],
    [
      'per order cap',
      (i) => {
        i.executionQuote.maximumExposureMinor = '3001';
      },
      'per_order_limit',
    ],
    [
      'shared exposure',
      (i) => {
        i.exposure.reservedMinor = '7401';
      },
      'shared_period_limit',
    ],
    [
      'unknown exposure',
      (i) => {
        i.exposure.unknownExposureBounded = false;
      },
      'exposure_unverified',
    ],
    [
      'prior policy exposure missing',
      (i) => {
        i.exposure.includesPriorPolicyExposure = false;
      },
      'exposure_unverified',
    ],
    [
      'stale exposure',
      (i) => {
        i.exposure.asOf = '2026-10-26T11:59:29Z';
      },
      'exposure_unverified',
    ],
    [
      'frequency',
      (i) => {
        i.exposure.ordersInPeriod = 3;
      },
      'frequency_limit',
    ],
    [
      'incomplete cooldown history',
      (i) => {
        i.exposure.ordersInPeriod = 1;
      },
      'order_history_incomplete',
    ],
    [
      'cooldown',
      (i) => {
        i.exposure.lastOrderAt = '2026-10-26T11:59:00Z';
      },
      'cooldown',
    ],
  ])('fails closed: %s', (_name, mutate, reason) => {
    const input = automaticInputFixture();
    mutate(input);
    const result = evaluateAutomaticOrder(input);
    expect(result.decision).not.toBe('allow');
    expect(result.reasons).toContain(reason);
    expect(result.candidate).toBeNull();
  });
  it('incoming suppresses need; unknown and late arrivals never masquerade as available stock', () => {
    const input = automaticInputFixture();
    input.stock.incoming = [
      {
        id: 'order-1',
        cycleId: 'previous-need',
        units: '20',
        arrivalAt: '2026-10-27T12:00:00Z',
        state: 'confirmed',
      },
    ];
    expect(evaluateAutomaticOrder(input).reasons).toContain('threshold_not_reached');
    input.stock.incoming[0]!.arrivalAt = '2026-11-20T12:00:00Z';
    expect(evaluateAutomaticOrder(input).reasons).toContain('late_incoming_requires_review');
    input.stock.incoming[0]!.state = 'uncertain';
    expect(evaluateAutomaticOrder(input).reasons).toContain('uncertain_order');
    input.stock.incoming[0]!.state = 'confirmed';
    input.stock.incoming[0]!.units = null;
    expect(evaluateAutomaticOrder(input).reasons).toContain('incoming_unverified');
  });
  it('does not count received or cancelled incoming again', () => {
    const input = automaticInputFixture();
    input.stock.incoming = ['received', 'cancelled'].map((state, n) => ({
      id: `order-${n}`,
      cycleId: null,
      units: '200',
      arrivalAt: null,
      state,
    }));
    expect(evaluateAutomaticOrder(input).decision).toBe('allow');
  });
  it('uses reserved stock and eligible incoming exactly and bounds the decision by the oldest evidence', () => {
    const input = automaticInputFixture();
    input.stock.reservedUnits = '0.5';
    input.stock.incoming = [
      {
        id: 'order-1',
        cycleId: 'previous-need',
        units: '1.5',
        arrivalAt: '2026-10-27T12:00:00Z',
        state: 'confirmed',
      },
    ];
    input.offer.quotedPacks = input.executionQuote.packs = '1';
    input.executionQuote.maximumExposureMinor = '1600';
    expect(evaluateAutomaticOrder(input)).toMatchObject({
      decision: 'allow',
      candidate: {
        requiredUnits: '12',
        packs: '1',
        suppliedUnits: '12',
        expiresAt: '2026-10-26T12:00:30.000Z',
      },
    });
    input.stock.incoming.push(input.stock.incoming[0]!);
    expect(evaluateAutomaticOrder(input).reasons).toContain('incoming_conflict');
    input.stock.incoming = [];
    input.stock.reservedUnits = '3';
    expect(evaluateAutomaticOrder(input).reasons).toContain('reservations_exceed_stock');
  });
  it('cycle survives policy edits and clock ticks but changes with a genuinely new authoritative need', () => {
    const input = automaticInputFixture(),
      first = evaluateAutomaticOrder(input).candidate!.cycleKey;
    input.policy.revision =
      input.expectedRevision =
      input.authority.policyRevision =
      input.exposure.policyRevision =
        3;
    input.asOf = '2026-10-26T12:00:01Z';
    expect(evaluateAutomaticOrder(input).candidate!.cycleKey).toBe(first);
    input.stock.cycleId = 'need-2';
    expect(evaluateAutomaticOrder(input).candidate!.cycleKey).not.toBe(first);
  });
  it('suppresses a confirmed order for this cycle even if a bad handoff says the cycle is open', () => {
    const input = automaticInputFixture();
    input.stock.incoming = [
      {
        id: 'order-1',
        cycleId: input.stock.cycleId,
        units: '1',
        arrivalAt: '2026-10-27T12:00:00Z',
        state: 'confirmed',
      },
    ];
    expect(evaluateAutomaticOrder(input).reasons).toContain('order_for_cycle_exists');
    input.stock.incoming[0]!.cycleId = null;
    expect(evaluateAutomaticOrder(input).reasons).toContain('incoming_cycle_unverified');
  });
  it('never exposes foreign policy or quote snapshots', () => {
    const input = automaticInputFixture();
    input.policy.organizationId = policyIds.actor;
    expect(evaluateAutomaticOrder(input)).toMatchObject({ policyRevision: null, candidate: null });
  });
  it('returns a review for malformed/unknown evidence and holds absent policy', () => {
    const input = automaticInputFixture();
    expect(evaluateAutomaticOrder({ ...input, policy: null }).decision).toBe('hold');
    expect(evaluateAutomaticOrder({ ...input, stock: { onHand: NaN } }).decision).toBe('review');
    expect(evaluateAutomaticOrder({ ...input, plan: {} as never }).decision).toBe('review');
  });
});
