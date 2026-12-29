/**
 * Reorder-by dates (PM-539) — pure, no I/O, no clock.
 *
 * For one product in one building (the reorder engine's unit), answers "when do
 * I have to order this so it arrives before we run out?":
 *
 *   order-by = first shortage in the chronological stock/arrival projection
 *              − delivery days − buffer days            (never before today)
 *
 * Usage comes only from eligible consumption (consumption.ts) over the same
 * 60-day window computeBurnRate uses, and fewer than 3 recorded uses give no
 * date at all — never an invented one. Delivery time is measured from this
 * store's past orders once there are enough of them, otherwise assumed (the
 * store's setting, then the typical time for the kind of item) and labelled so.
 * The suggested quantity is the engine's own shortfall, rounded up to whole
 * packs the way the Buy card sells them. The engine stays authoritative for buy
 * vs move: the loader only plans groups that are not a move.
 */
import { z } from 'zod';
import type { VendorScorecard } from '@/lib/vendor-universe/scorecard';
import { normalizePackSize, packsForUnits } from '@/lib/buy/pack';
import { computeBurnRate, type QuantityChange } from './burn-rate';
import {
  analyzeConsumption,
  consumptionCoverageSchema,
  type ConsumptionAnalysis,
} from './consumption-coverage';
import { defaultLeadDays } from './urgency';

export const REORDER_BY_WINDOW_DAYS = 60;
/** Extra days allowed on top of delivery ("2 extra days as a buffer"). */
export const REORDER_BY_BUFFER_DAYS = 2;
/** Recorded uses below which the date is only a rough estimate. */
const CONFIDENT_SAMPLE_MIN = 8;

/** measured = from this store's past orders; vendor / category = assumed. */
export type LeadSource = 'measured' | 'vendor' | 'category';

/** A plan's map key: one per building × product. */
export function reorderByKey(buildingId: string, productKey: string): string {
  return `${buildingId} ${productKey}`;
}

export interface ReorderByInput {
  buildingId: string;
  buildingName: string | null;
  productKey: string;
  productName: string;
  /** Eligible consumption of every row of this product in this building. */
  consumption: QuantityChange[];
  /** False when a sibling stock row has no verified usage series. */
  allSeriesObserved?: boolean;
  /** Σ on hand across those rows. */
  onHand: number;
  /** Explicit clock supplied by the reader; the pure core never reads wall time. */
  asOf?: string;
  /** False when counts/identity/authority are not ready for a dated answer. */
  stockReady?: boolean;
  /** Orders on the way to those rows; a null quantity was never recorded. */
  incoming: IncomingReceipt[];
  lead: {
    scorecard: VendorScorecard | null;
    vendorLeadDays: number | null;
    category: string | null;
  };
  /** The engine's buy quantity for this building × product, or null when it is not short. */
  shortfallUnits: number | null;
  /** Some row of the product in this building has a target (a real par). */
  hasTarget: boolean;
  /** Units per pack of the offer the Buy card quotes. */
  packSize: number;
}

export interface IncomingReceipt {
  id?: string;
  expectedQty: number | null;
  /** A source instant only; date-only or missing ETA stays unprojected. */
  arrivalAt?: string | null;
  status?: 'purchased' | 'awaiting_receipt' | 'cancelled' | 'received' | 'approved';
}

export interface ArrivalProjection {
  asOf: string | null;
  firstShortageAt: string | null;
  daysUntilShortage: number | null;
  includedUnits: number;
  excluded: {
    unknownEta: number;
    unknownQuantity: number;
    overdue: number;
    late: number;
    unconfirmed: number;
    conflicting: number;
  };
}

function uniqueIncoming(incoming: readonly IncomingReceipt[]) {
  const byId = new Map<string, IncomingReceipt>();
  const conflicts = new Set<string>();
  const unnamed: IncomingReceipt[] = [];
  for (const order of incoming) {
    if (!order.id) {
      unnamed.push(order);
      continue;
    }
    const previous = byId.get(order.id);
    if (
      previous &&
      (previous.expectedQty !== order.expectedQty ||
        previous.arrivalAt !== order.arrivalAt ||
        previous.status !== order.status)
    )
      conflicts.add(order.id);
    byId.set(order.id, order);
  }
  return {
    orders: [
      ...unnamed,
      ...[...byId].filter(([id]) => !conflicts.has(id)).map(([, order]) => order),
    ],
    conflicts: conflicts.size,
  };
}

/** Receipts may extend later coverage but can never erase the first unmet demand. */
function projectArrivals(
  i: ReorderByInput,
  rate: number | null,
  orders: IncomingReceipt[],
  conflicts: number,
): ArrivalProjection {
  const parsed = z.iso.datetime({ offset: true }).safeParse(i.asOf);
  const asOf = parsed.success ? Date.parse(parsed.data) : null;
  const result: ArrivalProjection = {
    asOf: parsed.success ? parsed.data : null,
    firstShortageAt: null,
    daysUntilShortage: null,
    includedUnits: 0,
    excluded: {
      unknownEta: 0,
      unknownQuantity: 0,
      overdue: 0,
      late: 0,
      unconfirmed: 0,
      conflicting: conflicts,
    },
  };
  const arrivals: { day: number; units: number }[] = [];
  for (const order of orders) {
    if (order.status !== 'purchased' && order.status !== 'awaiting_receipt') {
      result.excluded.unconfirmed++;
      continue;
    }
    if (
      order.expectedQty === null ||
      !Number.isFinite(order.expectedQty) ||
      order.expectedQty < 0
    ) {
      result.excluded.unknownQuantity++;
      continue;
    }
    const eta = z.iso.datetime({ offset: true }).safeParse(order.arrivalAt);
    if (!eta.success || asOf === null) {
      result.excluded.unknownEta++;
      continue;
    }
    const day = (Date.parse(eta.data) - asOf) / 86_400_000;
    if (day < 0) {
      result.excluded.overdue++;
      continue;
    }
    arrivals.push({ day, units: order.expectedQty });
  }
  if (rate === null) return result;
  let stock = i.onHand,
    day = 0;
  const sorted = arrivals.sort((a, b) => a.day - b.day);
  for (let n = 0; n < sorted.length; n++) {
    const arrival = sorted[n]!;
    const emptyAt = day + stock / rate;
    if (emptyAt + 1e-9 < arrival.day) {
      result.excluded.late += sorted.length - n;
      break;
    }
    stock = Math.max(0, stock - (arrival.day - day) * rate) + arrival.units;
    day = arrival.day;
    result.includedUnits += arrival.units;
  }
  const days = day + stock / rate;
  if (!Number.isFinite(days)) return result;
  result.daysUntilShortage = days;
  if (asOf !== null) {
    const at = asOf + days * 86_400_000;
    if (Number.isFinite(at) && Math.abs(at) <= 8.64e15)
      result.firstShortageAt = new Date(at).toISOString();
  }
  return result;
}

/** Everything the date rests on, for display. */
export interface ReorderByEvidence {
  usage?: ConsumptionAnalysis;
  usageEvidenceIds?: string[];
  projection?: ArrivalProjection;
  stockNeedsVerification?: boolean;
  windowDays: number;
  sampleCount: number;
  unitsPerWeek: number | null;
  onHand: number;
  incomingUnits: number;
  incomingOrders: number;
  incomingUnknownQty: number;
  leadDays: number;
  leadSource: LeadSource;
  bufferDays: number;
  /** Days the stock (and what is on the way) lasts at this pace; null without a date. */
  daysLeft: number | null;
}

interface ReorderByBase {
  buildingId: string;
  buildingName: string | null;
  productKey: string;
  productName: string;
  evidence: ReorderByEvidence;
  suggested: { packs: number; packSize: number; units: number } | null;
  nextAction: 'set_target' | 'check_prices' | null;
}

export type ReorderByPlan =
  | (ReorderByBase & { status: 'insufficient_history' })
  | (ReorderByBase & {
      status: 'dated';
      /** Days from today; 0 = order today. */
      daysUntilOrder: number;
      confidence: 'low' | 'medium' | 'high';
    });

export type DatedReorderByPlan = Extract<ReorderByPlan, { status: 'dated' }>;

const round1 = (n: number): number => Math.round(n * 10) / 10;

function leadTime(lead: ReorderByInput['lead']): { days: number; source: LeadSource } {
  const card = lead.scorecard;
  if (card?.avgCycleDays != null && (card.confidence === 'medium' || card.confidence === 'high')) {
    return { days: Math.ceil(card.avgCycleDays), source: 'measured' };
  }
  if (
    lead.vendorLeadDays != null &&
    Number.isFinite(lead.vendorLeadDays) &&
    lead.vendorLeadDays >= 0
  ) {
    return { days: lead.vendorLeadDays, source: 'vendor' };
  }
  return { days: defaultLeadDays(lead.category), source: 'category' };
}

/** The engine's shortfall in whole packs. Nothing without a target or a shortfall
 *  (packsForUnits would turn 0 into 1). */
function suggestedFor(i: ReorderByInput): ReorderByBase['suggested'] {
  if (!i.hasTarget || i.shortfallUnits == null || i.shortfallUnits <= 0) return null;
  const packSize = normalizePackSize(i.packSize);
  const packs = packsForUnits(i.shortfallUnits, packSize);
  return { packs, packSize, units: packs * packSize };
}

export function planReorderBy(i: ReorderByInput): ReorderByPlan {
  const burn = computeBurnRate(i.consumption, REORDER_BY_WINDOW_DAYS);
  const coverage = i.consumption.some((c) => c.usage) ? analyzeConsumption(i.consumption) : null;
  const unitsPerDay =
    i.stockReady !== false &&
    Number.isFinite(i.onHand) &&
    i.onHand >= 0 &&
    i.allSeriesObserved !== false &&
    burn.unitsPerDay != null &&
    burn.unitsPerDay > 0
      ? burn.unitsPerDay
      : null;
  const onHand = i.onHand;
  const unique = uniqueIncoming(i.incoming);
  const orders = unique.orders.filter(
    (o) => !o.status || o.status === 'purchased' || o.status === 'awaiting_receipt',
  );
  const projection = projectArrivals(i, unitsPerDay, unique.orders, unique.conflicts);

  let incomingUnits = 0;
  let incomingUnknownQty = 0;
  for (const order of orders) {
    if (order.expectedQty == null || !Number.isFinite(order.expectedQty) || order.expectedQty < 0)
      incomingUnknownQty += 1;
    else incomingUnits += Math.max(0, order.expectedQty);
  }

  const lead = leadTime(i.lead);
  const evidence: ReorderByEvidence = {
    ...(coverage ? { usage: coverage } : {}),
    ...(coverage
      ? {
          usageEvidenceIds: [
            ...new Set(
              i.consumption.flatMap((c) => {
                const parsed = consumptionCoverageSchema.safeParse(c.usage?.coverage);
                return parsed.success ? [parsed.data.evidenceId] : [];
              }),
            ),
          ].sort(),
        }
      : {}),
    projection,
    ...(i.stockReady === false || !Number.isFinite(i.onHand) || i.onHand < 0
      ? { stockNeedsVerification: true }
      : {}),
    windowDays: coverage?.coveredDays ?? REORDER_BY_WINDOW_DAYS,
    sampleCount: burn.dataPoints,
    unitsPerWeek: unitsPerDay == null ? null : round1(unitsPerDay * 7),
    onHand,
    incomingUnits,
    incomingOrders: orders.length,
    incomingUnknownQty,
    leadDays: lead.days,
    leadSource: lead.source,
    bufferDays: REORDER_BY_BUFFER_DAYS,
    daysLeft: null,
  };
  const base = {
    buildingId: i.buildingId,
    buildingName: i.buildingName,
    productKey: i.productKey,
    productName: i.productName,
    suggested: suggestedFor(i),
  };

  if (unitsPerDay == null || projection.daysUntilShortage === null) {
    return {
      ...base,
      status: 'insufficient_history',
      evidence,
      nextAction: i.hasTarget ? 'check_prices' : 'set_target',
    };
  }

  // The epsilon keeps float division honest: 23 / (23 / 60) is 59.999…, not 59.
  const daysLeft = Math.floor(projection.daysUntilShortage + 1e-9);
  const daysUntilOrder = Math.max(0, daysLeft - lead.days - REORDER_BY_BUFFER_DAYS);
  const confidence =
    coverage?.status === 'partial' || burn.dataPoints < CONFIDENT_SAMPLE_MIN
      ? 'low'
      : lead.source === 'measured'
        ? 'high'
        : 'medium';

  return {
    ...base,
    status: 'dated',
    evidence: { ...evidence, daysLeft },
    nextAction: i.hasTarget ? null : 'set_target',
    daysUntilOrder,
    confidence,
  };
}

/**
 * The soonest dated plan per product — what a product card shows when the
 * product is stocked in several buildings. Products without a date are left out.
 */
export function earliestDatedPlanByProduct(
  plans: Iterable<ReorderByPlan>,
): Map<string, DatedReorderByPlan> {
  const earliest = new Map<string, DatedReorderByPlan>();
  for (const plan of plans) {
    if (plan.status !== 'dated') continue;
    const current = earliest.get(plan.productKey);
    // Dates clamp at today, so a tie goes to the building that runs out first —
    // the one Compare stores measures "too late" against too.
    const sooner =
      !current ||
      plan.daysUntilOrder < current.daysUntilOrder ||
      (plan.daysUntilOrder === current.daysUntilOrder &&
        (plan.evidence.daysLeft ?? Infinity) < (current.evidence.daysLeft ?? Infinity));
    if (sooner) earliest.set(plan.productKey, plan);
  }
  return earliest;
}

/** A plan as words: serializable, shared by the Buy card, the item page and the phone. */
export interface ReorderByView {
  /** 'today' | 'by tomorrow' | 'in 5 days'; null without a date. Never a weekday or
   *  date: the words are built on a UTC server, and a US evening is already the
   *  next day in UTC, so a named day would give the buyer a day too many. */
  when: string | null;
  headline: string;
  /** One line for a card; null without a date. */
  summary: string | null;
  detail: string;
  rows: { label: string; value: string }[];
  footnote: string | null;
  nextAction: {
    kind: 'set_target' | 'check_prices';
    label: 'Set a target' | 'Check prices';
  } | null;
  orderToday: boolean;
}

const defaultUnit = (n: number): string => (n === 1 ? 'unit' : 'units');
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function whenFor(plan: DatedReorderByPlan): string {
  if (plan.daysUntilOrder === 0) return 'today';
  if (plan.daysUntilOrder === 1) return 'by tomorrow';
  return `in ${plan.daysUntilOrder} days`;
}

/** A store's delivery setting is a placeholder default unless someone changed
 *  it, so an assumed time never claims to be the store's real one. */
function leadValue(e: ReorderByEvidence): string {
  const days = plural(e.leadDays, 'day', 'days');
  return e.leadSource === 'measured'
    ? `${days} · measured from your past orders`
    : `${days} · assumed`;
}

function incomingValue(e: ReorderByEvidence, unit: (n: number) => string): string {
  if (e.incomingOrders === 0) return 'No open orders';
  const orders = plural(e.incomingOrders, 'order', 'orders');
  if (e.incomingUnknownQty === 0) return `${orders} · ${e.incomingUnits} ${unit(e.incomingUnits)}`;
  if (e.incomingUnknownQty === e.incomingOrders) {
    return `${orders} on the way — quantity not recorded`;
  }
  return `${orders} · ${e.incomingUnits} ${unit(e.incomingUnits)}, ${e.incomingUnknownQty} with quantity not recorded`;
}

function arrivalQualification(e: ReorderByEvidence): string | null {
  const excluded = e.projection?.excluded;
  if (!excluded) return null;
  const notes: string[] = [];
  if (excluded.late)
    notes.push(
      `${excluded.late} ${excluded.late === 1 ? 'delivery arrives' : 'deliveries arrive'} after the first shortage`,
    );
  if (excluded.overdue) notes.push(`${excluded.overdue} overdue; receiving not confirmed`);
  if (excluded.unknownEta) notes.push(`${excluded.unknownEta} without a confirmed arrival time`);
  if (excluded.unknownQuantity) notes.push(`${excluded.unknownQuantity} with unknown quantity`);
  if (excluded.conflicting) notes.push(`${excluded.conflicting} with conflicting evidence`);
  if (excluded.unconfirmed) notes.push(`${excluded.unconfirmed} not confirmed as incoming`);
  return notes.length ? `Not included in coverage: ${notes.join('; ')}.` : null;
}

function suggestedValue(plan: ReorderByPlan, unit: (n: number) => string): string | null {
  if (plan.evidence.stockNeedsVerification) return null;
  const s = plan.suggested;
  if (s) {
    const units = `${s.units} ${unit(s.units)}`;
    return s.packSize > 1
      ? `${units} · ${plural(s.packs, 'pack', 'packs')} of ${s.packSize}`
      : units;
  }
  return plan.nextAction === 'set_target' ? 'Set a target first' : null;
}

const lastsFor = (daysLeft: number): string =>
  daysLeft === 0 ? 'less than a day' : `about ${plural(daysLeft, 'day', 'days')}`;

export function describeReorderBy(
  plan: ReorderByPlan,
  unit: (n: number) => string = defaultUnit,
): ReorderByView {
  const e = plan.evidence;
  const dated =
    plan.status === 'dated' && !e.stockNeedsVerification && plan.nextAction !== 'set_target'
      ? plan
      : null;
  const when = dated ? whenFor(dated) : null;

  const rows: { label: string; value: string }[] = [];
  if (plan.buildingName) rows.push({ label: 'Building', value: plan.buildingName });
  if (dated && e.unitsPerWeek != null) {
    rows.push({ label: 'Typical usage', value: `${e.unitsPerWeek} ${unit(e.unitsPerWeek)}/week` });
  }
  rows.push({
    label: 'On hand',
    value: e.stockNeedsVerification
      ? 'Not verified — check the count'
      : `${e.onHand} ${unit(e.onHand)}`,
  });
  rows.push({
    label: 'Usage window',
    value: `Last ${e.windowDays} days · ${plural(e.sampleCount, 'recorded use', 'recorded uses')}`,
  });
  rows.push({ label: 'Delivery estimate', value: leadValue(e) });
  rows.push({ label: 'Already on the way', value: incomingValue(e, unit) });
  const arrivalNote = arrivalQualification(e);
  if (arrivalNote) rows.push({ label: 'Arrival coverage', value: arrivalNote });
  const suggested = suggestedValue(plan, unit);
  if (suggested) rows.push({ label: 'Suggested quantity', value: suggested });

  const nextAction =
    plan.nextAction === 'set_target'
      ? ({ kind: 'set_target', label: 'Set a target' } as const)
      : plan.nextAction === 'check_prices'
        ? ({ kind: 'check_prices', label: 'Check prices' } as const)
        : null;

  if (!dated || e.daysLeft == null) {
    return {
      when: null,
      headline: e.stockNeedsVerification
        ? 'Verify the count before planning'
        : plan.nextAction === 'set_target'
          ? 'Set a target before planning'
          : 'Not enough usage history yet',
      summary: null,
      detail: e.stockNeedsVerification
        ? 'Resolve the count or product mapping before relying on a reorder date.'
        : plan.nextAction === 'set_target'
          ? 'Set a target for this item to measure the shortage. A usage estimate alone does not establish how much to buy.'
          : 'A reorder date will appear when there is enough reliable information.',
      rows,
      footnote: null,
      nextAction: e.stockNeedsVerification && plan.nextAction !== 'set_target' ? null : nextAction,
      orderToday: false,
    };
  }

  const left =
    e.daysLeft === 0 ? 'Less than a day left.' : `About ${plural(e.daysLeft, 'day', 'days')} left.`;
  const onTheWay = (e.projection?.includedUnits ?? 0) > 0 ? ' and what is on the way' : '';
  const updates = "We'll update it when your counts, usage or delivery information changes.";
  return {
    when,
    headline: `Order ${when}`,
    summary: `${left} Delivery takes about ${plural(e.leadDays, 'day', 'days')}.`,
    detail: `At this pace, your stock${onTheWay} lasts ${lastsFor(e.daysLeft)}. Allow ${plural(e.leadDays, 'day', 'days')} for delivery and ${plural(e.bufferDays, 'extra day', 'extra days')} as a buffer.`,
    rows,
    footnote:
      dated.confidence === 'low'
        ? `This is a rough estimate from limited usage history. ${updates}`
        : `This is an estimate. ${updates}`,
    nextAction,
    orderToday: dated.daysUntilOrder === 0,
  };
}
