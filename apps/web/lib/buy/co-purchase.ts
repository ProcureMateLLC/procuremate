import { z } from 'zod';
import { spendFactSchema, type SpendFact } from '@/lib/reports/spend-metrics';

export const CO_PURCHASE_VERSION = 'procurement-association-v1';
const day = z.iso.date();
const windowSchema = z
  .strictObject({ start: day, end: day })
  .refine((v) => v.start < v.end, 'Window end must follow start');
export const coPurchasePolicySchema = z.strictObject({
  version: z.string().min(1).max(100),
  window: windowSchema,
  minimumSeedBaskets: z.number().int().min(1).max(50_000),
  minimumPairBaskets: z.number().int().min(1).max(50_000),
  // Lift must strictly exceed this rational threshold. No floating-point boundary.
  minimumLift: z.strictObject({
    numerator: z.number().int().min(0).max(1000),
    denominator: z.number().int().min(1).max(1000),
  }),
  limit: z.number().int().min(1).max(20),
  maxPerDiversityGroup: z.number().int().min(1).max(20),
});
export type CoPurchasePolicy = z.infer<typeof coPurchasePolicySchema>;
/** Consumer input only. P23 owns proof of compatibility and its producer.
 * C10 is not frozen: this shape/version needs integration coordination before serving. */
export const coPurchaseCompatibilitySchema = z.strictObject({
  organizationId: z.uuid(),
  version: z.string().min(1).max(100),
  checkedAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
  pairs: z
    .array(
      z.strictObject({
        seedId: z.uuid(),
        productId: z.uuid(),
        diversityKey: z.string().min(1).max(100),
        evidenceId: z.string().min(1).max(300),
      }),
    )
    .max(1000),
});
export type CoPurchaseCompatibility = z.infer<typeof coPurchaseCompatibilitySchema>;
export interface ProcurementBasket {
  kind: 'verified_procurement';
  organizationId: string;
  purchaseId: string;
  businessDate: string;
  productIds: string[];
  evidenceFactIds: string[];
}
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** P12 already enforces source purpose and tenant scope. Preserve its financial
 * lineage, then count each exact product once per original procurement claim. */
export function buildProcurementBaskets(
  organizationId: string,
  input: readonly SpendFact[],
  asOf: string,
): ProcurementBasket[] {
  z.uuid().parse(organizationId);
  day.parse(asOf);
  if (input.length > 50_000)
    throw new Error('Procurement history exceeds the bounded evaluation limit');
  const facts = input
    .map((f) => spendFactSchema.parse(f))
    .filter(
      (f) =>
        ['verified_purchase', 'supplier_credit'].includes(f.measureKind) && f.businessDate < asOf,
    );
  const byId = new Map(facts.map((f) => [f.id, f]));
  if (byId.size !== facts.length) throw new Error('Duplicate financial fact IDs');
  const children = new Map<string, SpendFact[]>();
  for (const fact of facts)
    if (fact.originalEventId) {
      if (!byId.has(fact.originalEventId)) throw new Error('Incomplete procurement lineage');
      const rows = children.get(fact.originalEventId) ?? [];
      rows.push(fact);
      children.set(fact.originalEventId, rows);
    }
  const visited = new Set<string>(),
    baskets = new Map<string, ProcurementBasket>();
  for (const root of facts.filter((f) => f.originalEventId === null)) {
    const lineage = [root];
    for (const fact of lineage) {
      if (visited.has(fact.id)) throw new Error('Cyclic procurement lineage');
      visited.add(fact.id);
      lineage.push(...(children.get(fact.id) ?? []));
    }
    if (
      root.measureKind !== 'verified_purchase' ||
      !root.productId ||
      !root.inventoryItemId ||
      root.quantity === '0' ||
      lineage.some(
        (f) =>
          f.productId !== root.productId ||
          f.currency !== root.currency ||
          f.exponent !== root.exponent ||
          f.sourceAmountBasis !== root.sourceAmountBasis,
      )
    )
      continue;
    const net = lineage.reduce((sum, fact) => sum + BigInt(fact.sourceAmountMinor), 0n);
    if (net < 0n || (BigInt(root.sourceAmountMinor) > 0n && net === 0n)) continue;
    const basket = baskets.get(root.claimId) ?? {
      kind: 'verified_procurement' as const,
      organizationId,
      purchaseId: root.claimId,
      businessDate: root.businessDate,
      productIds: [],
      evidenceFactIds: [],
    };
    if (basket.businessDate !== root.businessDate)
      throw new Error('One purchase has conflicting business dates');
    basket.productIds.push(root.productId);
    basket.evidenceFactIds.push(...lineage.map((f) => f.id));
    baskets.set(root.claimId, basket);
  }
  if (visited.size !== facts.length) throw new Error('Cyclic procurement lineage');
  return [...baskets.values()]
    .map((basket) => ({
      ...basket,
      productIds: [...new Set(basket.productIds)].sort(order),
      evidenceFactIds: [...new Set(basket.evidenceFactIds)].sort(order),
    }))
    .sort((a, b) => order(a.businessDate, b.businessDate) || order(a.purchaseId, b.purchaseId));
}
const basketSchema = z.strictObject({
  kind: z.literal('verified_procurement'),
  organizationId: z.uuid(),
  purchaseId: z.uuid(),
  businessDate: day,
  productIds: z.array(z.uuid()).max(1000),
  evidenceFactIds: z.array(z.uuid()).max(5000),
});
function scopedBaskets(
  org: string,
  baskets: readonly ProcurementBasket[],
  window: CoPurchasePolicy['window'],
) {
  z.uuid().parse(org);
  windowSchema.parse(window);
  if (baskets.length > 50_000) throw new Error('Too many procurement baskets');
  const parsed = baskets.map((b) => basketSchema.parse(b));
  if (parsed.some((b) => b.organizationId !== org)) throw new Error('Procurement tenant mismatch');
  if (new Set(parsed.map((b) => b.purchaseId)).size !== parsed.length)
    throw new Error('Duplicate procurement baskets');
  return parsed
    .filter(
      (b) =>
        b.businessDate >= window.start && b.businessDate < window.end && b.productIds.length > 0,
    )
    .map((b) => ({ ...b, productIds: [...new Set(b.productIds)].sort(order) }));
}
function fraction(n: bigint, d: bigint) {
  let a = n,
    b = d;
  while (b) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return { numerator: String(n / a), denominator: String(d / a) };
}
export interface CoPurchaseSuggestion {
  productId: string;
  seedId: string;
  diversityKey: string;
  compatibilityEvidenceId: string;
  counts: { baskets: number; seed: number; candidate: number; together: number };
  support: ReturnType<typeof fraction>;
  confidence: ReturnType<typeof fraction>;
  lift: ReturnType<typeof fraction>;
  explanation: string;
  evidencePurchaseIds: string[];
  rankingVersion: typeof CO_PURCHASE_VERSION;
  policyVersion: string;
}

/** No offer/price/orderability or inferred substitute is manufactured here. */
export function buildCoPurchaseSuggestions(input: {
  organizationId: string;
  baskets: readonly ProcurementBasket[];
  seedIds: readonly string[];
  policy: CoPurchasePolicy;
  compatibility: CoPurchaseCompatibility;
  now: string;
  hiddenProductIds?: readonly string[];
  alreadyPresentedProductIds?: readonly string[];
}): CoPurchaseSuggestion[] {
  const policy = coPurchasePolicySchema.parse(input.policy),
    compatibility = coPurchaseCompatibilitySchema.parse(input.compatibility);
  const now = Date.parse(z.iso.datetime({ offset: true }).parse(input.now));
  if (compatibility.organizationId !== input.organizationId)
    throw new Error('Compatibility tenant mismatch');
  if (
    Date.parse(compatibility.checkedAt) > now ||
    Date.parse(compatibility.expiresAt) <= now ||
    Date.parse(policy.window.end + 'T00:00:00Z') > now
  )
    throw new Error('Fresh compatibility and completed evidence window required');
  const seeds = [...new Set(z.array(z.uuid()).max(20).parse(input.seedIds))];
  const baskets = scopedBaskets(input.organizationId, input.baskets, policy.window);
  const suppressed = new Set([
    ...seeds,
    ...(input.hiddenProductIds ?? []),
    ...(input.alreadyPresentedProductIds ?? []),
  ]);
  const memberships = new Map<string, Set<string>>();
  for (const basket of baskets)
    for (const product of basket.productIds) {
      const ids = memberships.get(product) ?? new Set<string>();
      ids.add(basket.purchaseId);
      memberships.set(product, ids);
    }
  const candidates: CoPurchaseSuggestion[] = [],
    seenPairs = new Set<string>();
  for (const pair of compatibility.pairs) {
    const pairKey = `${pair.seedId}:${pair.productId}`;
    if (seenPairs.has(pairKey)) throw new Error('Conflicting duplicate compatibility decision');
    seenPairs.add(pairKey);
    if (!seeds.includes(pair.seedId) || suppressed.has(pair.productId)) continue;
    const seed = memberships.get(pair.seedId),
      candidate = memberships.get(pair.productId);
    if (!seed || !candidate || seed.size < policy.minimumSeedBaskets) continue;
    const together = [...seed].filter((id) => candidate.has(id)).sort(order);
    if (together.length < policy.minimumPairBaskets) continue;
    const liftN = BigInt(together.length) * BigInt(baskets.length),
      liftD = BigInt(seed.size) * BigInt(candidate.size);
    if (
      liftN * BigInt(policy.minimumLift.denominator) <=
      liftD * BigInt(policy.minimumLift.numerator)
    )
      continue;
    candidates.push({
      productId: pair.productId,
      seedId: pair.seedId,
      diversityKey: pair.diversityKey,
      compatibilityEvidenceId: pair.evidenceId,
      counts: {
        baskets: baskets.length,
        seed: seed.size,
        candidate: candidate.size,
        together: together.length,
      },
      support: fraction(BigInt(together.length), BigInt(baskets.length)),
      confidence: fraction(BigInt(together.length), BigInt(seed.size)),
      lift: fraction(liftN, liftD),
      explanation: `Your team bought these exact products together in ${together.length} of ${seed.size} eligible mapped purchases containing the selected product, from ${policy.window.start} to ${policy.window.end} (end excluded).`,
      evidencePurchaseIds: together,
      rankingVersion: CO_PURCHASE_VERSION,
      policyVersion: policy.version,
    });
  }
  candidates.sort(
    (a, b) =>
      b.counts.together - a.counts.together ||
      b.counts.together * a.counts.seed - a.counts.together * b.counts.seed ||
      order(a.productId, b.productId) ||
      order(a.seedId, b.seedId),
  );
  const groups = new Map<string, number>(),
    products = new Set<string>(),
    result: CoPurchaseSuggestion[] = [];
  for (const candidate of candidates) {
    if (
      products.has(candidate.productId) ||
      (groups.get(candidate.diversityKey) ?? 0) >= policy.maxPerDiversityGroup
    )
      continue;
    products.add(candidate.productId);
    groups.set(candidate.diversityKey, (groups.get(candidate.diversityKey) ?? 0) + 1);
    result.push(candidate);
    if (result.length === policy.limit) break;
  }
  return result;
}

/** Offline diagnostic only. This does not grant cross-org source rights or serving consent. */
export function coPurchaseAggregate(
  organizationId: string,
  baskets: readonly ProcurementBasket[],
  window: CoPurchasePolicy['window'],
) {
  const scoped = scopedBaskets(organizationId, baskets, window),
    products = new Map<string, number>(),
    pairs = new Map<string, number>();
  for (const basket of scoped) {
    if (basket.productIds.length > 100)
      throw new Error('Basket too large for bounded aggregate preparation');
    for (const [i, a] of basket.productIds.entries()) {
      products.set(a, (products.get(a) ?? 0) + 1);
      for (const b of basket.productIds.slice(i + 1)) {
        const key = `${a}:${b}`;
        pairs.set(key, (pairs.get(key) ?? 0) + 1);
        if (pairs.size > 10_000)
          throw new Error('Aggregate pair budget exceeded; no partial aggregate returned');
      }
    }
  }
  return {
    version: CO_PURCHASE_VERSION,
    organizationId,
    window,
    purpose: 'own_org_diagnostic' as const,
    crossOrgEligible: false as const,
    basketCount: scoped.length,
    products: [...products]
      .sort(([a], [b]) => order(a, b))
      .map(([productId, baskets]) => ({ productId, baskets })),
    pairs: [...pairs]
      .sort(([a], [b]) => order(a, b))
      .map(([key, baskets]) => {
        const [a, b] = key.split(':');
        return { productA: a!, productB: b!, baskets };
      }),
  };
}

/** Chronological business-date holdout. No future basket enters training; no
 * click labels. Late-arrival/as-known-at validation needs real source timestamps. */
export function evaluateCoPurchases(input: {
  organizationId: string;
  baskets: readonly ProcurementBasket[];
  policy: CoPurchasePolicy;
  cutoff: string;
  holdoutEnd: string;
  compatibility: CoPurchaseCompatibility;
  curatedProductIds: readonly string[];
}) {
  day.parse(input.cutoff);
  day.parse(input.holdoutEnd);
  if (!(input.policy.window.start < input.cutoff && input.cutoff < input.holdoutEnd))
    throw new Error('Chronological split required');
  const policy = coPurchasePolicySchema.parse({
    ...input.policy,
    window: { start: input.policy.window.start, end: input.cutoff },
  });
  const training = scopedBaskets(input.organizationId, input.baskets, policy.window);
  const holdout = scopedBaskets(input.organizationId, input.baskets, {
    start: input.cutoff,
    end: input.holdoutEnd,
  });
  const freq = new Map<string, number>();
  for (const basket of training)
    for (const id of basket.productIds) freq.set(id, (freq.get(id) ?? 0) + 1);
  const repeat = [...freq.keys()].sort((a, b) => freq.get(b)! - freq.get(a)! || order(a, b));
  const metrics = {
    association: { hits: 0, offered: 0 },
    repeat: { hits: 0, offered: 0 },
    curated: { hits: 0, offered: 0 },
  };
  let cases = 0,
    relevant = 0;
  for (const basket of holdout) {
    if (basket.productIds.length < 2) continue;
    const seed = basket.productIds[0]!,
      targets = new Set(basket.productIds.slice(1));
    cases++;
    relevant += targets.size;
    const now = input.cutoff + 'T00:00:00Z';
    const associations = buildCoPurchaseSuggestions({
      organizationId: input.organizationId,
      baskets: training,
      seedIds: [seed],
      policy,
      compatibility: input.compatibility,
      now,
    }).map((s) => s.productId);
    const allowed = new Map(
      input.compatibility.pairs
        .filter((p) => p.seedId === seed)
        .map((p) => [p.productId, p.diversityKey]),
    );
    const baseline = (ids: readonly string[]) => {
      const groups = new Map<string, number>(),
        chosen: string[] = [];
      for (const id of ids) {
        const group = allowed.get(id);
        if (
          !group ||
          id === seed ||
          chosen.includes(id) ||
          (groups.get(group) ?? 0) >= policy.maxPerDiversityGroup
        )
          continue;
        chosen.push(id);
        groups.set(group, (groups.get(group) ?? 0) + 1);
        if (chosen.length === policy.limit) break;
      }
      return chosen;
    };
    for (const [key, ids] of Object.entries({
      association: associations,
      repeat: baseline(repeat),
      curated: baseline(input.curatedProductIds),
    })) {
      const metric = metrics[key as keyof typeof metrics];
      metric.offered += ids.length;
      metric.hits += ids.filter((id) => targets.has(id)).length;
    }
  }
  return {
    version: CO_PURCHASE_VERSION,
    policyVersion: policy.version,
    trainingBaskets: training.length,
    holdoutBaskets: holdout.length,
    cases,
    relevant,
    metrics,
    evidence: 'offline_business_date_holdout' as const,
    servingValidated: false as const,
  };
}
