import { z } from 'zod';
import {
  assertMoney,
  assertMinor,
  assertQuantity,
  convertQuantity,
  decimalToMinor,
  type ExactMoneyV1,
} from '@procuremate/shared-types';
import type { ReorderByPlan } from '@/lib/buy-agent/reorder-by';

const id = z.string().trim().min(1).max(256);
const instant = z.iso.datetime({ offset: true });
const minor = z.string().refine((v) => {
  try {
    return assertMinor(v) >= 0n;
  } catch {
    return false;
  }
});
const positiveInteger = minor.refine((v) => BigInt(v) > 0n);
const cost = z.object({
  state: z.enum(['known', 'estimated', 'unknown']),
  amountMinor: minor.nullable(),
  basis: z.enum(['per_pack', 'order']),
});
const eligibility = z.enum(['eligible', 'ineligible', 'unknown']);

/** the team's C15 comparison input. NOT a source normalizer or assertion of external acceptance.
 * P33 must supply the verified identity, conversion, quantity-specific costs and provenance.
 * Legacy CatalogueOffer/StoreRow is deliberately not assignable to this boundary. */
export const deliveredOfferSchema = z.object({
  version: z.literal('c15-comparison-v1'),
  offerId: id,
  organizationId: id,
  productId: id,
  variant: id,
  condition: z.enum(['new', 'used', 'refurbished']),
  sellerId: id,
  listingId: id,
  destinationId: id,
  source: z.object({
    evidenceId: id,
    url: z.url({ protocol: /^https?$/ }).max(2048),
    method: id,
    observedAt: instant,
    version: id,
  }),
  purchaseUnit: id,
  conversion: z
    .object({
      fromUnit: id,
      toUnit: id,
      numerator: positiveInteger,
      denominator: positiveInteger,
      evidenceId: id,
    })
    .nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  exponent: z.number().int().min(0).max(18),
  quotedPacks: positiveInteger,
  costs: z.object({ price: cost, shipping: cost, tax: cost, fees: cost, discount: cost }),
  eligibility: z.object({
    destination: eligibility,
    membership: eligibility,
    subscription: eligibility,
    discount: eligibility,
  }),
  requiresMembership: z.boolean(),
  requiresSubscription: z.boolean(),
  availability: z.enum(['available', 'unavailable', 'unknown']),
  arrival: z.object({ earliest: instant, latest: instant }).nullable(),
  expiresAt: instant.nullable(),
});
export type DeliveredOffer = z.infer<typeof deliveredOfferSchema>;
export interface DeliveredComparisonRequest {
  organizationId: string;
  productId: string;
  variant: string;
  destinationId: string;
  condition: DeliveredOffer['condition'];
  baseUnit: string;
  requiredUnits: string;
  currency: string;
  exponent: number;
  asOf: string;
  maxAgeSeconds: number;
  allowMembershipPrice?: boolean;
  allowSubscriptionPrice?: boolean;
  /** P11 owns shortage, incoming, lead time and buffer. No duplicate reorder formula here. */
  plan: ReorderByPlan | null;
}
export interface DeliveredComparisonRow {
  offerId: string | null;
  eligible: boolean;
  reasons: string[];
  packs: string | null;
  suppliedUnits: string | null;
  excessUnits: string | null;
  total: ExactMoneyV1 | null;
  evidenceIds: string[];
}
export interface DeliveredComparison {
  version: 'delivered-comparison-v1';
  state: 'available' | 'unavailable';
  bestOfferId: string | null;
  rows: DeliveredComparisonRow[];
  reasons: string[];
}
const quantityScale = (v: string) => BigInt(decimalToMinor(assertQuantity(v), 18));
function unscaleQuantity(v: bigint): string {
  const digits = v.toString().padStart(19, '0');
  return assertQuantity(
    `${digits.slice(0, -18)}.${digits.slice(-18)}`.replace(/0+$/, '').replace(/\.$/, ''),
  );
}

/** Validates the same scoped P11 evidence consumers already use; never reprojects stock. */
export function verifiedPriceTiming(request: DeliveredComparisonRequest) {
  const p = request.plan,
    projection = p?.evidence.projection;
  const asOf = Date.parse(request.asOf),
    projectedAt = Date.parse(projection?.asOf ?? '');
  const shortage = Date.parse(projection?.firstShortageAt ?? '');
  if (
    p?.status !== 'dated' ||
    p.productKey !== request.productId ||
    p.buildingId !== request.destinationId ||
    p.evidence.stockNeedsVerification ||
    p.evidence.usage?.status !== 'complete' ||
    !Number.isFinite(projectedAt) ||
    projectedAt > asOf ||
    asOf - projectedAt > request.maxAgeSeconds * 1000 ||
    !Number.isFinite(shortage) ||
    !Number.isFinite(p.daysUntilOrder) ||
    p.daysUntilOrder < 0 ||
    !Number.isFinite(p.evidence.leadDays) ||
    p.evidence.leadDays < 0 ||
    !Number.isFinite(p.evidence.bufferDays) ||
    p.evidence.bufferDays < 0 ||
    (projection?.excluded.conflicting ?? 0) > 0
  )
    return null;
  return { firstShortageAt: shortage, orderBy: projectedAt + p.daysUntilOrder * 86400000 };
}

export function compareDeliveredOffers(
  request: DeliveredComparisonRequest,
  rawOffers: readonly unknown[],
): DeliveredComparison {
  const result: DeliveredComparison = {
    version: 'delivered-comparison-v1',
    state: 'unavailable',
    bestOfferId: null,
    rows: [],
    reasons: [],
  };
  let required: bigint;
  try {
    required = quantityScale(request.requiredUnits);
    assertMoney({ amountMinor: '0', currency: request.currency, exponent: request.exponent });
    if (
      required <= 0n ||
      !instant.safeParse(request.asOf).success ||
      !Number.isSafeInteger(request.maxAgeSeconds) ||
      request.maxAgeSeconds <= 0 ||
      ![
        request.organizationId,
        request.productId,
        request.variant,
        request.destinationId,
        request.baseUnit,
      ].every((v) => id.safeParse(v).success)
    )
      throw new Error('invalid request');
  } catch {
    result.reasons.push('invalid_request');
    return result;
  }
  const timing = verifiedPriceTiming(request),
    now = Date.parse(request.asOf);
  const ids = new Set<string>();
  for (const raw of rawOffers) {
    const row: DeliveredComparisonRow = {
      offerId: null,
      eligible: false,
      reasons: [],
      packs: null,
      suppliedUnits: null,
      excessUnits: null,
      total: null,
      evidenceIds: [],
    };
    result.rows.push(row);
    const parsed = deliveredOfferSchema.safeParse(raw);
    if (!parsed.success) {
      row.reasons.push('invalid_offer');
      continue;
    }
    const o = parsed.data;
    if (o.organizationId !== request.organizationId) {
      row.reasons.push('wrong_organization');
      continue; // No foreign IDs, prices or evidence are returned by this consumer.
    }
    row.offerId = o.offerId;
    if (ids.has(o.offerId)) row.reasons.push('duplicate_offer');
    ids.add(o.offerId);
    row.evidenceIds = [o.source.evidenceId, ...(o.conversion ? [o.conversion.evidenceId] : [])];
    if (
      o.productId !== request.productId ||
      o.variant !== request.variant ||
      o.condition !== request.condition
    )
      row.reasons.push('different_product');
    if (o.destinationId !== request.destinationId || o.eligibility.destination !== 'eligible')
      row.reasons.push('destination_ineligible');
    if (o.currency !== request.currency || o.exponent !== request.exponent)
      row.reasons.push('different_currency');
    if (
      o.requiresMembership &&
      (request.allowMembershipPrice !== true || o.eligibility.membership !== 'eligible')
    )
      row.reasons.push('membership_ineligible');
    if (
      o.requiresSubscription &&
      (request.allowSubscriptionPrice !== true || o.eligibility.subscription !== 'eligible')
    )
      row.reasons.push('subscription_ineligible');
    if (o.availability !== 'available') row.reasons.push('availability_unverified');
    if (
      Date.parse(o.source.observedAt) > now ||
      now - Date.parse(o.source.observedAt) > request.maxAgeSeconds * 1000
    )
      row.reasons.push('stale_or_future_quote');
    if (!o.expiresAt || Date.parse(o.expiresAt) <= now)
      row.reasons.push('quote_expired_or_unbounded');
    if (!timing) row.reasons.push('timing_unverified');
    if (
      !o.arrival ||
      Date.parse(o.arrival.earliest) < now ||
      Date.parse(o.arrival.latest) < Date.parse(o.arrival.earliest)
    )
      row.reasons.push('arrival_unverified');
    else if (timing && Date.parse(o.arrival.latest) > timing.firstShortageAt)
      row.reasons.push('arrives_after_shortage');
    try {
      const pack = convertQuantity('1', o.purchaseUnit, request.baseUnit, o.conversion);
      if (pack === null || quantityScale(pack) <= 0n) throw new Error('unknown pack');
      const packUnits = quantityScale(pack),
        packs = (required + packUnits - 1n) / packUnits;
      row.packs = assertMinor(packs.toString()).toString();
      row.suppliedUnits = convertQuantity(
        row.packs,
        o.purchaseUnit,
        request.baseUnit,
        o.conversion,
      );
      row.excessUnits = unscaleQuantity(quantityScale(row.suppliedUnits!) - required);
      if (packs.toString() !== o.quotedPacks) row.reasons.push('quantity_costs_unverified');
      let total = 0n,
        complete = true;
      for (const [name, component] of Object.entries(o.costs)) {
        if (name === 'discount' && o.eligibility.discount === 'ineligible') continue;
        if (
          (name === 'discount' && o.eligibility.discount !== 'eligible') ||
          component.state !== 'known' ||
          component.amountMinor === null
        ) {
          complete = false;
          row.reasons.push(`${name}_unverified`);
          continue;
        }
        const amount =
          assertMinor(component.amountMinor) * (component.basis === 'per_pack' ? packs : 1n);
        total += name === 'discount' ? -amount : amount;
      }
      if (complete) {
        if (total < 0n) throw new Error('negative exposure');
        row.total = assertMoney({
          amountMinor: total.toString(),
          currency: o.currency,
          exponent: o.exponent,
        });
      }
    } catch {
      row.reasons.push('unsupported_units_or_amount');
    }
    row.eligible = row.reasons.length === 0 && row.total !== null;
  }
  // Conflicting repeats invalidate every copy, including the first, rather than selecting one.
  const duplicated = new Set(
    result.rows.filter((r) => r.reasons.includes('duplicate_offer')).map((r) => r.offerId),
  );
  for (const row of result.rows)
    if (duplicated.has(row.offerId)) {
      row.eligible = false;
      if (!row.reasons.includes('duplicate_offer')) row.reasons.push('duplicate_offer');
    }
  result.rows.sort(
    (a, b) =>
      Number(b.eligible) - Number(a.eligible) ||
      (a.eligible && b.eligible
        ? BigInt(a.total!.amountMinor) < BigInt(b.total!.amountMinor)
          ? -1
          : BigInt(a.total!.amountMinor) > BigInt(b.total!.amountMinor)
            ? 1
            : 0
        : 0) ||
      (a.offerId ?? '').localeCompare(b.offerId ?? ''),
  );
  const best = result.rows.find((r) => r.eligible);
  if (best) {
    result.state = 'available';
    result.bestOfferId = best.offerId;
  } else result.reasons.push('no_comparable_delivered_offer');
  return result;
}
