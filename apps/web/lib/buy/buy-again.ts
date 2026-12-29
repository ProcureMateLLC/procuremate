import { z } from 'zod';
import type { SpendFact, SpendMoney } from '@/lib/reports/spend-metrics';
import { describeReorderBy, type ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import type { ReorderBoard } from './reorder-board';

export const REPEAT_PROFILE_VERSION = 'repeat-purchases-v1';
export const repeatPreferenceSchema = z.strictObject({
  productId: z.uuid(),
  preference: z.enum(['normal', 'pinned', 'hidden']),
});
export type RepeatPreference = z.infer<typeof repeatPreferenceSchema>;
export interface BuyAgainLine {
  /** Original verified purchase claim, never an accepted recommendation. */
  sourceOrderId: string;
  productId: string;
  inventoryItemId: string;
  displayName: string;
  vendorName: string | null;
  vendorWebsite: string | null;
  sourceUrl: string | null;
  /** Legacy phone only: exact USD per-each price, otherwise unrepresentable. */
  unitPrice: number | null;
  quantity: string | null;
  unit: string | null;
  lastPurchase: SpendMoney | null;
  lastOrderedAt: string;
  timesOrdered: number;
  intervalDays: number | null;
  pinned: boolean;
  hidden: boolean;
  scope: 'team' | 'buyer';
  evidenceIds: string[];
  need: number;
  qualification: string;
  rankingVersion: typeof REPEAT_PROFILE_VERSION;
}
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const day = (value: string) => Date.parse(value.slice(0, 10) + 'T00:00:00Z') / 86_400_000;

/** The installed phone has no currency, unit, unknown-price or exact-decimal slot. */
function legacyPrice(fact: SpendFact): number | null {
  if (
    fact.currency !== 'USD' ||
    fact.exponent !== 2 ||
    fact.unit !== 'each' ||
    fact.quantity === null ||
    !/^[1-9]\d*$/.test(fact.quantity) ||
    fact.amountMinor === null
  )
    return null;
  const cents = BigInt(fact.amountMinor),
    quantity = BigInt(fact.quantity);
  if (cents < 0n || cents % quantity !== 0n || cents / quantity > BigInt(Number.MAX_SAFE_INTEGER))
    return null;
  const price = Number(cents / quantity) / 100;
  return Number.isFinite(price) && Math.round(price * 100) === Number(cents / quantity)
    ? price
    : null;
}

/** Complete purpose-eligible C04 facts. Group by exact product and original purchase,
 * not document count, room, recommendation state, uploader or payment. */
export function buildBuyAgain(input: {
  facts: readonly SpendFact[];
  preferences: readonly RepeatPreference[];
  now: Date;
  buyerId?: string;
  board?: ReorderBoard;
  plans?: Map<string, ReorderByPlan> | null;
}): BuyAgainLine[] {
  const unique = new Map(input.facts.map((fact) => [fact.id, fact]));
  if (unique.size !== input.facts.length) throw new Error('Duplicate purchase evidence');
  const children = new Map<string, SpendFact[]>();
  for (const fact of unique.values())
    if (fact.originalEventId) {
      const list = children.get(fact.originalEventId) ?? [];
      list.push(fact);
      children.set(fact.originalEventId, list);
    }
  const family = (root: SpendFact): SpendFact[] => {
    const result = [root],
      seen = new Set([root.id]);
    for (const parent of result)
      for (const child of children.get(parent.id) ?? []) {
        if (seen.has(child.id)) throw new Error('Cyclic purchase evidence');
        seen.add(child.id);
        result.push(child);
      }
    return result;
  };
  const groups = new Map<string, SpendFact[]>();
  for (const fact of unique.values()) {
    if (
      fact.measureKind !== 'verified_purchase' ||
      fact.originalEventId ||
      !fact.productId ||
      !fact.inventoryItemId ||
      day(fact.businessDate) > day(input.now.toISOString()) ||
      (input.buyerId && fact.buyerId !== input.buyerId)
    )
      continue;
    const lineage = family(fact);
    // A fully credited/reversed paid line is not a repeat purchase. A genuinely free purchase may be.
    if (lineage.some((f) => f.currency !== fact.currency || f.exponent !== fact.exponent)) continue;
    const net = lineage.reduce((sum, f) => sum + BigInt(f.sourceAmountMinor), 0n);
    if (net < 0n || (BigInt(fact.sourceAmountMinor) > 0n && net === 0n)) continue;
    const list = groups.get(fact.productId) ?? [];
    list.push(fact);
    groups.set(fact.productId, list);
  }
  const preferences = new Map(input.preferences.map((p) => [p.productId, p.preference]));
  const lines: BuyAgainLine[] = [];
  for (const [productId, facts] of groups) {
    facts.sort((a, b) => compare(b.businessDate, a.businessDate) || compare(a.id, b.id));
    const latest = facts[0]!;
    const claims = new Set(facts.map((f) => f.claimId));
    const dates = [...new Set(facts.map((f) => f.businessDate))].sort();
    const gaps = dates
      .slice(1)
      .map((d, i) => day(d) - day(dates[i]!))
      .sort((a, b) => a - b);
    const intervalDays = dates.length >= 3 ? gaps[Math.floor(gaps.length / 2)]! : null;
    const sameDay = facts.filter((f) => f.businessDate === latest.businessDate);
    // Date-only ties and split room allocations have no trustworthy latest line price/quantity.
    const unambiguous = sameDay.length === 1 && family(latest).length === 1;
    const plans = [...(input.plans?.values() ?? [])].filter((p) => p.productKey === productId);
    const move = input.board?.rebalances.some((p) => p.productKey === productId) ?? false;
    const buy = input.board?.buys.some((p) => p.productKey === productId) ?? false;
    const verify = plans.some((p) => p.evidence.stockNeedsVerification);
    const incoming = plans.filter((p) => p.evidence.incomingOrders > 0);
    const qualification = [
      verify
        ? 'Verify the count'
        : move
          ? 'Move available stock first'
          : buy
            ? 'Current stock needs attention'
            : 'Usual purchase; check current need',
      ...incoming.map((p) => {
        const view = describeReorderBy(p);
        const arrival = view.rows.find((row) => row.label === 'Arrival coverage')?.value;
        return (
          (p.buildingName ?? 'Location') +
          ': ' +
          view.detail +
          (arrival ? ' ' + arrival : '') +
          (view.footnote ? ' ' + view.footnote : '')
        );
      }),
      input.plans == null ? 'Arrival-aware plan unavailable' : null,
    ]
      .filter(Boolean)
      .join(' · ');
    lines.push({
      sourceOrderId: latest.claimId,
      productId,
      inventoryItemId: latest.inventoryItemId!,
      displayName: latest.itemName ?? 'Recorded product',
      vendorName: unambiguous ? latest.supplier : null,
      sourceUrl: null,
      vendorWebsite: null,
      unitPrice: unambiguous ? legacyPrice(latest) : null,
      quantity: unambiguous ? latest.quantity : null,
      unit: unambiguous ? latest.unit : null,
      lastPurchase: unambiguous
        ? { amountMinor: latest.amountMinor, currency: latest.currency, exponent: latest.exponent }
        : null,
      lastOrderedAt: latest.businessDate,
      timesOrdered: claims.size,
      intervalDays,
      pinned: preferences.get(productId) === 'pinned',
      hidden: preferences.get(productId) === 'hidden',
      scope: input.buyerId ? 'buyer' : 'team',
      evidenceIds: facts.flatMap((f) => family(f).map((x) => x.id)).sort(compare),
      need: verify ? 3 : move ? 2 : buy ? 1 : 0,
      qualification,
      rankingVersion: REPEAT_PROFILE_VERSION,
    });
  }
  const due = (line: BuyAgainLine) =>
    line.intervalDays !== null &&
    day(input.now.toISOString()) - day(line.lastOrderedAt) >= line.intervalDays;
  return lines.sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      b.need - a.need ||
      Number(due(b)) - Number(due(a)) ||
      compare(b.lastOrderedAt, a.lastOrderedAt) ||
      b.timesOrdered - a.timesOrdered ||
      compare(a.productId, b.productId),
  );
}

export function buyAgainReason(line: BuyAgainLine): string {
  return (
    (line.scope === 'buyer' ? 'Your' : 'Team') +
    ' verified purchases: ' +
    line.timesOrdered +
    ' · last ' +
    line.lastOrderedAt.slice(0, 10) +
    (line.intervalDays === null
      ? ''
      : ' · typical recorded interval ' + line.intervalDays + ' days') +
    ' · ' +
    line.qualification
  );
}
