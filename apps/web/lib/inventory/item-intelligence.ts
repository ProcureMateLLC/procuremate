import { z } from 'zod';
import { assertQuantity } from '@procuremate/shared-types';
import type { ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import { REORDER_BY_WINDOW_DAYS } from '@/lib/buy-agent/reorder-by';
import type { ConsumptionAnalysis } from '@/lib/buy-agent/consumption-coverage';
import type { OpenOrder } from '@/lib/ordering/open-orders';
import type { SpendFact, SpendMetrics } from '@/lib/reports/spend-metrics';
import type { VerifiedOffersEvidence } from '@/lib/sourcing/verified-comparison';
import type { ProductRoomRecord } from './reorder-engine';
import { qualifyStockAuthority, type StockAuthoritySnapshots } from './stock-authority-snapshot';

export const ITEM_INTELLIGENCE_VERSION = 'item-intelligence-v1';
export const itemIntelligenceScopeSchema = z
  .strictObject({
    organizationId: z.uuid(),
    productId: z.uuid(),
    buildingId: z.uuid(),
    asOf: z.iso.datetime({ offset: true }),
    window: z.strictObject({
      start: z.iso.date(),
      end: z.iso.date(),
      timezone: z
        .string()
        .min(1)
        .max(100)
        .refine((zone) => {
          try {
            new Intl.DateTimeFormat('en-US', { timeZone: zone });
            return true;
          } catch {
            return false;
          }
        }, 'Unknown timezone'),
    }),
  })
  .refine((v) => v.window.start < v.window.end, 'Reporting window must be ordered');
export type ItemIntelligenceScope = z.infer<typeof itemIntelligenceScopeSchema>;

export interface ItemPurchaseEvidence {
  status: 'available' | 'restricted' | 'unavailable' | 'not_requested';
  metrics: SpendMetrics | null;
  facts: SpendFact[];
}

/** Quantities stay in their recorded units. Credits are money facts, not physical returns. */
function purchaseQuantities(facts: SpendFact[]) {
  const groups = new Map<string, { units: bigint; scale: number; evidenceIds: string[] }>();
  let unknown = 0;
  for (const fact of facts.filter((f) => f.measureKind === 'verified_purchase')) {
    if (fact.quantity === null || !fact.unit) {
      unknown++;
      continue;
    }
    assertQuantity(fact.quantity);
    const [whole, fraction = ''] = fact.quantity.split('.');
    const current = groups.get(fact.unit) ?? { units: 0n, scale: 0, evidenceIds: [] };
    const scale = Math.max(fraction.length, current.scale);
    current.units =
      current.units * 10n ** BigInt(scale - current.scale) +
      BigInt(whole! + fraction) * 10n ** BigInt(scale - fraction.length);
    current.scale = scale;
    current.evidenceIds.push(fact.id);
    groups.set(fact.unit, current);
  }
  return {
    unknownCount: unknown,
    byUnit: [...groups]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([unit, total]) => {
        const digits = total.units.toString().padStart(total.scale + 1, '0');
        const quantity = total.scale
          ? `${digits.slice(0, -total.scale)}.${digits.slice(-total.scale)}`
              .replace(/0+$/, '')
              .replace(/\.$/, '')
          : digits;
        return { unit, quantity, evidenceIds: total.evidenceIds.sort() };
      }),
  };
}

function latestPrice(facts: SpendFact[]) {
  const purchases = facts.filter((f) => f.measureKind === 'verified_purchase');
  const latestDay = purchases
    .map((f) => f.businessDate)
    .sort()
    .at(-1);
  const latest = purchases.filter((f) => f.businessDate === latestDay);
  // Same-day date-only purchases have no trustworthy intra-day ordering.
  if (latest.length > 1 && latest.some((f) => f.datePrecision === 'date' || !f.occurredAt))
    return null;
  latest.sort((a, b) => Date.parse(b.occurredAt ?? '') - Date.parse(a.occurredAt ?? ''));
  if (
    latest.length > 1 &&
    Date.parse(latest[0]!.occurredAt!) === Date.parse(latest[1]!.occurredAt!)
  )
    return null;
  const fact = latest[0];
  if (fact?.quantity == null || fact.quantity === '0' || !fact.unit || fact.amountMinor === null)
    return null;
  assertQuantity(fact.quantity);
  // A ratio retains exact cents even when division would repeat; it is not a rounded quote.
  return {
    amountMinor: fact.amountMinor,
    currency: fact.currency,
    exponent: fact.exponent,
    perQuantity: fact.quantity,
    unit: fact.unit,
    businessDate: fact.businessDate,
    basis: 'allocated_gross_purchase' as const,
    evidenceId: fact.id,
  };
}

export function buildItemIntelligenceV1(input: {
  scope: ItemIntelligenceScope;
  records: ProductRoomRecord[];
  plan: ReorderByPlan | null;
  move: boolean;
  incoming: OpenOrder[];
  purchase: ItemPurchaseEvidence;
  lastVerified: { at: string; evidenceIds: string[] } | null;
  countHealth: 'verified_read' | 'unavailable';
  authorities: StockAuthoritySnapshots | null;
  usage?: ConsumptionAnalysis;
  /** PM-654: confirmed listings quoted live and compared (C15). Omitted: not requested. */
  offers?: VerifiedOffersEvidence;
}) {
  const scope = itemIntelligenceScopeSchema.parse(input.scope);
  if (
    !input.records.length ||
    input.records.some((r) => r.productKey !== scope.productId || r.buildingId !== scope.buildingId)
  )
    throw new Error('Item intelligence stock scope mismatch');
  const ids = new Set(input.records.map((r) => r.itemId));
  if (input.incoming.some((o) => !ids.has(o.inventoryItemId)))
    throw new Error('Item intelligence incoming scope mismatch');
  if (
    input.plan &&
    (input.plan.buildingId !== scope.buildingId || input.plan.productKey !== scope.productId)
  )
    throw new Error('Item intelligence plan scope mismatch');
  if (
    input.purchase.metrics &&
    (input.purchase.metrics.organizationId !== scope.organizationId ||
      input.purchase.metrics.request.start !== scope.window.start ||
      input.purchase.metrics.request.end !== scope.window.end ||
      input.purchase.metrics.request.timezone !== scope.window.timezone ||
      input.purchase.metrics.request.dateBasis !== 'purchase_business_date' ||
      input.purchase.metrics.request.amountBasis !== 'gross' ||
      input.purchase.metrics.request.filters.productIds?.length !== 1 ||
      input.purchase.metrics.request.filters.productIds[0] !== scope.productId ||
      input.purchase.metrics.request.filters.buildingIds?.length !== 1 ||
      input.purchase.metrics.request.filters.buildingIds[0] !== scope.buildingId)
  )
    throw new Error('Item intelligence purchase scope mismatch');
  if (
    input.purchase.status === 'available' &&
    (input.purchase.facts.length !== input.purchase.metrics?.coverage.factCount ||
      new Set(input.purchase.facts.map((f) => f.id)).size !== input.purchase.facts.length ||
      input.purchase.facts.some(
        (f) => f.productId !== scope.productId || f.buildingId !== scope.buildingId,
      ))
  )
    throw new Error('Item intelligence purchase facts do not reconcile');
  const authority = qualifyStockAuthority(input.records, input.authorities, scope.asOf);
  if (authority.items.some((row) => row.organization_id !== scope.organizationId))
    throw new Error('Item intelligence authority scope mismatch');
  const needsCount =
    authority.needsVerification ||
    input.countHealth !== 'verified_read' ||
    input.records.some(
      (r) =>
        r.stockNeedsVerification === true ||
        r.recordedOnHand === null ||
        r.buildingResolved === false ||
        !Number.isFinite(r.onhand) ||
        r.onhand < 0,
    ) ||
    input.plan?.evidence.stockNeedsVerification === true;
  const hasTarget = input.records.some((r) => r.parExplicit);
  const plan = input.plan;
  const usage: ConsumptionAnalysis | null = input.usage ?? plan?.evidence.usage ?? null;
  const offers = input.offers ?? { status: 'not_requested' as const };
  const missing = offers.status === 'available' ? [] : ['offer_contract'];
  if (authority.status !== 'available') missing.push('stock_authority_' + authority.status);
  if (!input.lastVerified) missing.push('last_verified_count');
  if (input.purchase.status !== 'available') missing.push('purchase_' + input.purchase.status);
  if (!usage?.unitsPerDay) missing.push('usage_coverage');
  if (needsCount) missing.push('verified_stock');
  const action = needsCount
    ? 'verify'
    : input.move
      ? 'move'
      : !hasTarget || plan?.status !== 'dated'
        ? 'verify'
        : plan.suggested
          ? 'buy'
          : 'none';
  const dated = !needsCount && hasTarget && plan?.status === 'dated' ? plan : null;
  const purchase = input.purchase;
  return {
    version: ITEM_INTELLIGENCE_VERSION as typeof ITEM_INTELLIGENCE_VERSION,
    contractVersion: 'restock-v2-binding-2026-10-25-draft.1' as const,
    scope,
    purchase: {
      status: purchase.status,
      spend: purchase.metrics?.buckets.filter((b) => b.dimension === 'total') ?? null,
      quantity: purchase.status === 'available' ? purchaseQuantities(purchase.facts) : null,
      lastPrice: purchase.status === 'available' ? latestPrice(purchase.facts) : null,
      historyCursor: purchase.metrics?.next ?? null,
      coverage: purchase.metrics?.coverage ?? null,
    },
    stock: {
      onHand: needsCount ? null : input.records.reduce((sum, r) => sum + r.onhand, 0),
      recordedByItem: input.records.map((r) => ({
        itemId: r.itemId,
        onHand: r.recordedOnHand === undefined ? r.onhand : r.recordedOnHand,
        needsVerification:
          r.stockNeedsVerification === true ||
          input.authorities === null ||
          authority.items.some((a) => a.id === r.itemId && a.needsVerification),
      })),
      available: null,
      incoming: input.incoming,
      authority: authority.items.length
        ? { version: 'stock-authority-v1' as const, items: authority.items }
        : null,
      authorityStatus: authority.status,
      lastVerified: input.lastVerified,
    },
    usage: usage
      ? {
          ...usage,
          window: {
            start: new Date(
              Date.parse(scope.asOf) - REORDER_BY_WINDOW_DAYS * 86_400_000,
            ).toISOString(),
            end: scope.asOf,
            nominalDays: REORDER_BY_WINDOW_DAYS,
          },
        }
      : null,
    reorder: {
      action,
      nextAction: needsCount
        ? 'verify_count'
        : input.move
          ? 'move_stock'
          : !hasTarget
            ? 'set_target'
            : plan?.status !== 'dated'
              ? 'verify_history'
              : 'review_plan',
      orderBy:
        dated?.evidence.projection?.asOf && dated.evidence.projection.firstShortageAt
          ? new Date(
              Date.parse(dated.evidence.projection.asOf) + dated.daysUntilOrder * 86_400_000,
            ).toISOString()
          : null,
      units: hasTarget && !needsCount ? (plan?.suggested?.units ?? null) : null,
      packs: hasTarget && !needsCount ? (plan?.suggested?.packs ?? null) : null,
      orderReady: false as const,
      plan,
      assumptions: [
        'Recorded on-hand must be correct.',
        'Source authority describes committed internal state, not external provider certification.',
        'Delivery times are estimates, not guarantees.',
      ],
    },
    // Each confirmed listing is its own variant and is compared on its own; no
    // answer here authorizes an order (orderReady stays false).
    offers: {
      status: offers.status,
      values: 'listings' in offers ? offers.listings : null,
    },
    quality: {
      missing,
      stale: usage?.reasons.some((r) => r === 'missing_sync' || r === 'uncovered_tail') ?? false,
      countHealth: input.countHealth,
    },
    provenance: {
      metricVersion: purchase.metrics?.metricVersion ?? null,
      analyticsReadAt: purchase.metrics?.freshness.analyticsReadAt ?? scope.asOf,
      sourceSync: authority.sourceSync,
      effectiveThrough: null,
      evidenceIds: [
        ...new Set([
          ...purchase.facts.flatMap((f) => [f.id, ...f.contributingFactIds]),
          ...input.incoming.flatMap((o) => o.evidenceIds ?? []),
          ...(plan?.evidence.usageEvidenceIds ?? []),
          ...(input.lastVerified?.evidenceIds ?? []),
          ...authority.items.flatMap((a) => (a.anchor_evidence ? [a.anchor_evidence] : [])),
          ...('listings' in offers
            ? offers.listings.flatMap((l) => l.comparison?.rows.flatMap((r) => r.evidenceIds) ?? [])
            : []),
        ]),
      ].sort(),
    },
  };
}
export type ItemIntelligenceV1 = ReturnType<typeof buildItemIntelligenceV1>;
