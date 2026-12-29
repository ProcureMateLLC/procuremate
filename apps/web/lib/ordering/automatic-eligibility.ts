import { z } from 'zod';
import type { ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import {
  compareDeliveredOffers,
  deliveredOfferSchema,
  verifiedPriceTiming,
} from '@/lib/pricing/delivered-comparison';
import {
  automaticPolicySchema,
  automaticPolicyPeriodKey,
  policyQuantity,
  policyMinor,
  scaledPolicyQuantity,
  policyQuantityFromScale,
  type AutomaticPolicy,
} from './automatic-policy';

const id = z.string().min(1).max(256),
  instant = z.iso.datetime({ offset: true });
/** Internal C07/C16 consumer boundary. P22/P36 must supply authenticated complete snapshots.
 * No browser route accepts these objects. No stock writer, reservation or executor lives here. */
const stockSchema = z.strictObject({
  snapshotId: id,
  organizationId: z.uuid(),
  productId: z.uuid(),
  roomId: z.uuid(),
  variant: id,
  baseUnit: id,
  asOf: instant,
  committed: z.boolean(),
  complete: z.boolean(),
  conflicts: z.array(id),
  onHand: policyQuantity,
  reservedUnits: policyQuantity,
  verdict: z.enum(['restock', 'move', 'ok']),
  cycleId: id,
  cycleState: z.enum(['open', 'claimed', 'uncertain', 'fulfilled']),
  incoming: z
    .array(
      z.strictObject({
        id,
        cycleId: id.nullable(),
        units: policyQuantity.nullable(),
        arrivalAt: instant.nullable(),
        state: z.enum(['confirmed', 'uncertain', 'cancelled', 'received']),
      }),
    )
    .max(1000),
});
const authoritySchema = z.strictObject({
  organizationId: z.uuid(),
  actorId: z.uuid(),
  role: z.enum(['owner', 'manager', 'staff']),
  active: z.boolean(),
  policyRevision: z.number().int(),
  binding: id,
  asOf: instant,
});
const exposureSchema = z.strictObject({
  snapshotId: id,
  organizationId: z.uuid(),
  asOf: instant,
  periodKey: id.max(512),
  policyRevision: z.number().int(),
  complete: z.boolean(),
  includesPriorPolicyExposure: z.boolean(),
  committedMinor: policyMinor,
  reservedMinor: policyMinor,
  unknownExposureBounded: z.boolean(),
  ordersInPeriod: z.number().int().nonnegative(),
  lastOrderAt: instant.nullable(),
});
const executionQuoteSchema = z.strictObject({
  evidenceId: id,
  offerId: id,
  organizationId: z.uuid(),
  providerGeneration: id,
  payerConnectionId: z.uuid(),
  binding: id,
  packs: policyMinor,
  maximumExposureMinor: policyMinor,
  currency: z.string(),
  exponent: z.number(),
  allCostsBounded: z.boolean(),
  expiresAt: instant,
});
export interface AutomaticEligibilityInput {
  organizationId: string;
  asOf: string;
  expectedRevision: number;
  inventoryItemId: string;
  policy: unknown;
  authority: unknown;
  stock: unknown;
  exposure: unknown;
  offer: unknown;
  executionQuote: unknown;
  /** P11 output tied to the SAME committed P22 snapshot; no independent demand model. */
  plan: ReorderByPlan | null;
  planStockSnapshotId: string | null;
}
export interface AutomaticEligibility {
  version: 'automatic-eligibility-v1';
  decision: 'allow' | 'hold' | 'review';
  reasons: string[];
  policyRevision: number | null;
  requiresPerOrderConfirmation: boolean;
  candidate: null | {
    cycleKey: string;
    inventoryItemId: string;
    productId: string;
    roomId: string;
    variant: string;
    requiredUnits: string;
    suppliedUnits: string;
    packs: string;
    destinationId: string;
    payerConnectionId: string;
    binding: string;
    offerId: string;
    providerGeneration: string;
    maximumExposure: { amountMinor: string; currency: string; exponent: number };
    periodKey: string;
    expiresAt: string;
    stockSnapshotId: string;
    exposureSnapshotId: string;
    evidenceIds: string[];
  };
}

/** An allow is advisory eligibility, NOT a reservation/dispatch token. P36 must atomically
 * revalidate current policy, source versions, cycle and shared exposure before dispatch. */
export function evaluateAutomaticOrder(input: AutomaticEligibilityInput): AutomaticEligibility {
  const result: AutomaticEligibility = {
    version: 'automatic-eligibility-v1',
    decision: 'review',
    reasons: [],
    policyRevision: null,
    requiresPerOrderConfirmation: true,
    candidate: null,
  };
  const stop = (reason: string, decision: 'hold' | 'review' = 'review') => {
    result.decision = decision;
    result.reasons.push(reason);
    return result;
  };
  try {
    if (!input.policy) return stop('policy_missing', 'hold');
    const parsed = automaticPolicySchema.safeParse(input.policy);
    if (!parsed.success) return stop('policy_invalid');
    const p: AutomaticPolicy = parsed.data,
      c = p.config;
    if (p.organizationId !== input.organizationId) return stop('organization_mismatch');
    result.policyRevision = p.revision;
    if (p.mode === 'off') return stop('policy_off', 'hold');
    if (p.revision !== input.expectedRevision) return stop('policy_changed');
    const now = Date.parse(instant.parse(input.asOf));
    const fresh = (at: string, seconds: number) =>
      Date.parse(at) <= now && now - Date.parse(at) <= seconds * 1000;
    if (
      !p.authorizedBy ||
      !p.authorizedAt ||
      Date.parse(p.authorizedAt) > now ||
      Date.parse(p.updatedAt) > now
    )
      return stop('operator_authorization_missing');
    const r = c.rules.find((r) => r.inventoryItemId === input.inventoryItemId);
    if (!r) return stop('product_not_authorized');
    const a = authoritySchema.safeParse(input.authority);
    if (
      !a.success ||
      a.data.organizationId !== p.organizationId ||
      a.data.actorId !== p.authorizedBy ||
      a.data.role === 'staff' ||
      !a.data.active ||
      a.data.policyRevision !== p.revision ||
      !p.bindings[r.inventoryItemId] ||
      a.data.binding !== p.bindings[r.inventoryItemId] ||
      !fresh(a.data.asOf, c.maxAuthorityAgeSeconds)
    )
      return stop('authority_or_binding_unverified');
    const s = stockSchema.safeParse(input.stock);
    if (!s.success) return stop('stock_missing_or_invalid');
    const stock = s.data;
    if (
      stock.organizationId !== p.organizationId ||
      stock.productId !== r.productId ||
      stock.roomId !== r.roomId ||
      stock.variant !== r.variant ||
      stock.baseUnit !== r.baseUnit
    )
      return stop('stock_scope_or_units_mismatch');
    if (
      !stock.committed ||
      !stock.complete ||
      stock.conflicts.length ||
      !fresh(stock.asOf, c.maxStockAgeSeconds)
    )
      return stop('stock_stale_or_conflicting');
    if (stock.cycleState !== 'open') return stop('cycle_already_claimed_or_uncertain', 'hold');
    if (stock.verdict === 'move') return stop('move_available', 'hold');
    if (stock.verdict !== 'restock') return stop('no_purchase_need', 'hold');
    if (input.planStockSnapshotId !== stock.snapshotId) return stop('plan_snapshot_mismatch');
    const request = {
      organizationId: p.organizationId,
      productId: r.productId,
      variant: r.variant,
      destinationId: r.destinationId,
      condition: r.condition,
      baseUnit: r.baseUnit,
      requiredUnits: '1',
      currency: c.currency,
      exponent: c.exponent,
      asOf: input.asOf,
      maxAgeSeconds: Math.min(c.maxStockAgeSeconds, c.maxQuoteAgeSeconds),
      plan: input.plan,
    };
    const timing = verifiedPriceTiming(request);
    if (!timing) return stop('reorder_timing_unverified');
    // A quote/seasonality cannot override the common engine's order-by deadline.
    if (timing.orderBy > now) return stop('not_due', 'hold');
    if (new Set(stock.incoming.map((i) => i.id)).size !== stock.incoming.length)
      return stop('incoming_conflict');
    let incoming = 0n;
    for (const i of stock.incoming) {
      if (i.state === 'cancelled' || i.state === 'received') continue;
      if (i.state === 'uncertain') return stop('uncertain_order', 'hold');
      if (i.cycleId === stock.cycleId) return stop('order_for_cycle_exists', 'hold');
      if (i.cycleId === null) return stop('incoming_cycle_unverified');
      if (!i.arrivalAt || i.units === null) return stop('incoming_unverified');
      const at = Date.parse(i.arrivalAt);
      if (at < now || at > timing.firstShortageAt) return stop('late_incoming_requires_review');
      incoming += scaledPolicyQuantity(i.units);
    }
    const onHand = scaledPolicyQuantity(stock.onHand),
      reserved = scaledPolicyQuantity(stock.reservedUnits);
    if (reserved > onHand) return stop('reservations_exceed_stock');
    const available = onHand - reserved + incoming;
    if (available > scaledPolicyQuantity(r.thresholdUnits))
      return stop('threshold_not_reached', 'hold');
    const required = scaledPolicyQuantity(r.targetUnits) - available;
    if (required <= 0n) return stop('incoming_satisfies_need', 'hold');
    request.requiredUnits = policyQuantityFromScale(required);
    const o = deliveredOfferSchema.safeParse(input.offer);
    if (!o.success || o.data.organizationId !== p.organizationId)
      return stop('quote_missing_or_invalid');
    if (!r.allowedSellerIds.includes(o.data.sellerId)) return stop('seller_not_authorized');
    const comparison = compareDeliveredOffers(request, [o.data]),
      quote = comparison.rows[0];
    if (!quote?.eligible || !quote.total || !quote.packs || !quote.suppliedUnits)
      return stop('delivered_quote_unverified');
    if (BigInt(quote.packs) > BigInt(r.maxPacks)) return stop('pack_cap_exceeded', 'hold');
    const e = executionQuoteSchema.safeParse(input.executionQuote);
    if (
      !e.success ||
      e.data.organizationId !== p.organizationId ||
      e.data.offerId !== o.data.offerId ||
      e.data.payerConnectionId !== r.payerConnectionId ||
      e.data.binding !== a.data.binding ||
      e.data.packs !== quote.packs ||
      !e.data.allCostsBounded ||
      Date.parse(e.data.expiresAt) <= now ||
      e.data.currency !== c.currency ||
      e.data.exponent !== c.exponent ||
      BigInt(e.data.maximumExposureMinor) < BigInt(quote.total.amountMinor)
    )
      return stop('executable_ceiling_unverified');
    const ceiling = BigInt(e.data.maximumExposureMinor);
    if (ceiling > BigInt(c.perOrderLimitMinor)) return stop('per_order_limit', 'hold');
    const periodKey = automaticPolicyPeriodKey(p.organizationId, c, input.asOf);
    const b = exposureSchema.safeParse(input.exposure);
    if (
      !b.success ||
      b.data.organizationId !== p.organizationId ||
      b.data.policyRevision !== p.revision ||
      !b.data.complete ||
      !b.data.includesPriorPolicyExposure ||
      !b.data.unknownExposureBounded ||
      b.data.periodKey !== periodKey ||
      !fresh(b.data.asOf, c.maxExposureAgeSeconds)
    )
      return stop('exposure_unverified');
    if (
      BigInt(b.data.committedMinor) + BigInt(b.data.reservedMinor) + ceiling >
      BigInt(c.periodLimitMinor)
    )
      return stop('shared_period_limit', 'hold');
    if (b.data.ordersInPeriod >= c.maxOrdersPerPeriod) return stop('frequency_limit', 'hold');
    if (b.data.ordersInPeriod > 0 && !b.data.lastOrderAt) return stop('order_history_incomplete');
    if (
      b.data.lastOrderAt &&
      (Date.parse(b.data.lastOrderAt) > now ||
        now - Date.parse(b.data.lastOrderAt) < c.cooldownSeconds * 1000)
    )
      return stop('cooldown', 'hold');
    result.candidate = {
      cycleKey: JSON.stringify([p.organizationId, r.productId, r.roomId, stock.cycleId]),
      inventoryItemId: r.inventoryItemId,
      productId: r.productId,
      roomId: r.roomId,
      variant: r.variant,
      requiredUnits: request.requiredUnits,
      suppliedUnits: quote.suppliedUnits,
      packs: quote.packs,
      destinationId: r.destinationId,
      payerConnectionId: r.payerConnectionId,
      binding: a.data.binding,
      offerId: o.data.offerId,
      providerGeneration: e.data.providerGeneration,
      maximumExposure: {
        amountMinor: e.data.maximumExposureMinor,
        currency: c.currency,
        exponent: c.exponent,
      },
      periodKey,
      expiresAt: new Date(
        Math.min(
          Date.parse(e.data.expiresAt),
          Date.parse(o.data.expiresAt!),
          Date.parse(stock.asOf) + c.maxStockAgeSeconds * 1000,
          Date.parse(a.data.asOf) + c.maxAuthorityAgeSeconds * 1000,
          Date.parse(b.data.asOf) + c.maxExposureAgeSeconds * 1000,
        ),
      ).toISOString(),
      stockSnapshotId: stock.snapshotId,
      exposureSnapshotId: b.data.snapshotId,
      evidenceIds: [...quote.evidenceIds, e.data.evidenceId],
    };
    result.requiresPerOrderConfirmation = p.mode === 'recommend';
    result.decision = p.mode === 'automatic' ? 'allow' : 'review';
    result.reasons = [
      p.mode === 'automatic' ? 'eligible_requires_atomic_claim' : 'per_order_confirmation_required',
    ];
    return result;
  } catch {
    return stop('invalid_evidence');
  }
}
