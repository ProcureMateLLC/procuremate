import { z } from 'zod';
import { ALL_VERTICALS } from '@procuremate/shared-types';

/** Approved local policy proposal 1; thresholds are NOT an anonymity proof. */
export const COHORT_POLICY = 'procurement-cohort-local-v1';
export const COHORT_PURPOSE = 'cross_business_procurement';
const instant = z.iso.datetime({ offset: true });
const quarter = z.string().regex(/^20\d{2}-Q[1-4]$/);
const lineageSchema = z.strictObject({
  id: z.uuid(),
  organizationId: z.uuid(),
  parents: z.array(z.uuid()).max(100),
  purpose: z.string().max(100),
  crossOrgAllowed: z.boolean(),
  expiresAt: instant,
});
const organizationSchema = z.strictObject({
  organizationId: z.uuid(),
  independentBusinessId: z.uuid().nullable(),
  vertical: z.enum(ALL_VERTICALS),
  consentRevision: z.number().int().positive(),
  baskets: z
    .array(
      z.strictObject({
        kind: z.literal('verified_procurement'),
        organizationId: z.uuid(),
        purchaseId: z.uuid(),
        businessDate: z.iso.date(),
        productIds: z.array(z.uuid()).max(50),
        evidenceFactIds: z.array(z.uuid()).min(1).max(500),
      }),
    )
    .max(1000),
  lineage: z.array(lineageSchema).max(5000),
});
export const cohortBatchSchema = z.strictObject({
  quarter,
  checkedAt: instant,
  sourceRevision: z.uuid(),
  organizations: z.array(organizationSchema).max(5000),
});
export type CohortBatch = z.infer<typeof cohortBatchSchema>;
export const cohortItemSchema = z.strictObject({
  productIds: z.array(z.uuid()).min(1).max(2),
  reason: z.literal('eligible_industry_procurement'),
});
export type CohortItem = z.infer<typeof cohortItemSchema>;
export const cohortConsentCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('opt_in'),
    expectedRevision: z.number().int().min(0),
    policyVersion: z.literal(COHORT_POLICY),
    consent: z.literal(true),
  }),
  z.strictObject({ action: z.literal('withdraw') }),
]);
export const cohortConsentSchema = z.strictObject({
  organizationId: z.uuid(),
  revision: z.number().int().min(0),
  optedIn: z.boolean(),
  policyVersion: z.literal(COHORT_POLICY),
  updatedAt: instant.nullable(),
});
export type CohortConsent = z.infer<typeof cohortConsentSchema>;
const sort = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function cohortQuarter(value: string, now: string) {
  quarter.parse(value);
  instant.parse(now);
  const year = Number(value.slice(0, 4)),
    q = Number(value.slice(-1));
  const start = `${year}-${String((q - 1) * 3 + 1).padStart(2, '0')}-01`;
  const end = q === 4 ? `${year + 1}-01-01` : `${year}-${String(q * 3 + 1).padStart(2, '0')}-01`;
  if (Date.parse(end + 'T00:00:00Z') > Date.parse(now))
    throw Error('A completed calendar quarter is required');
  return { start, end };
}

/** Pure privileged aggregation of an explicitly authorized P14 batch. This never
 * reads other tenants or turns P12 own-personalization evidence into source rights. */
export function buildCohort(raw: CohortBatch, now: string) {
  const batch = cohortBatchSchema.parse(raw),
    window = cohortQuarter(batch.quarter, now);
  const time = Date.parse(now),
    checked = Date.parse(batch.checkedAt);
  if (checked > time || time - checked > 60_000) throw Error('Fresh source authorization required');
  if (new Set(batch.organizations.map((o) => o.organizationId)).size !== batch.organizations.length)
    throw Error('Duplicate organization authorization');
  if (
    batch.organizations.reduce((n, o) => n + o.baskets.length, 0) > 10_000 ||
    batch.organizations.reduce((n, o) => n + o.lineage.length, 0) > 50_000
  )
    throw Error('Cohort input budget exceeded; no partial result');
  const groups = new Map<
    string,
    {
      verticals: Set<string>;
      products: Set<string>;
      pairs: Set<string>;
      participants: { organizationId: string; consentRevision: number; lineageIds: string[] }[];
      expires: number;
    }
  >();
  for (const org of batch.organizations) {
    if (!org.independentBusinessId) continue;
    const nodes = new Map(org.lineage.map((n) => [n.id, n]));
    if (nodes.size !== org.lineage.length) throw Error('Duplicate provenance nodes');
    const used = new Set<string>();
    let expires = checked + 300_000;
    const permissions = new Map<string, boolean>();
    const permitted = (id: string, path: Set<string>): boolean => {
      const cached = permissions.get(id);
      if (cached !== undefined) return cached;
      const node = nodes.get(id);
      if (
        !node ||
        path.has(id) ||
        path.size >= 100 ||
        node.organizationId !== org.organizationId ||
        node.purpose !== COHORT_PURPOSE ||
        !node.crossOrgAllowed ||
        Date.parse(node.expiresAt) <= time
      )
        return false;
      const next = new Set([...path, id]);
      const valid = node.parents.every((parent) => permitted(parent, next));
      permissions.set(id, valid);
      return valid;
    };
    const products = new Set<string>(),
      pairs = new Set<string>(),
      purchases = new Set<string>();
    for (const basket of org.baskets) {
      if (basket.organizationId !== org.organizationId) throw Error('Procurement tenant mismatch');
      if (purchases.has(basket.purchaseId)) throw Error('Duplicate procurement purchase');
      purchases.add(basket.purchaseId);
      if (basket.businessDate < window.start || basket.businessDate >= window.end) continue;
      const found = new Set<string>();
      if (!basket.evidenceFactIds.every((id) => permitted(id, new Set()))) continue;
      const pending = [...basket.evidenceFactIds];
      for (const id of pending)
        if (!found.has(id)) {
          found.add(id);
          pending.push(...nodes.get(id)!.parents);
        }
      const ids = [...new Set(basket.productIds)].sort(sort);
      if (!ids.length) continue;
      for (const id of found) {
        used.add(id);
        expires = Math.min(expires, Date.parse(nodes.get(id)!.expiresAt));
      }
      for (const [i, a] of ids.entries()) {
        products.add(a);
        for (const b of ids.slice(i + 1)) pairs.add(`${a}:${b}`);
      }
      // Keep only the stable lowest keys, independent of basket/line/account order.
      for (const set of [products, pairs])
        for (const key of [...set].sort(sort).slice(10)) set.delete(key);
    }
    if (!products.size) continue;
    const group = groups.get(org.independentBusinessId) ?? {
      verticals: new Set<string>(),
      products: new Set<string>(),
      pairs: new Set<string>(),
      participants: [],
      expires,
    };
    group.verticals.add(org.vertical);
    for (const product of products) group.products.add(product);
    for (const pair of pairs) group.pairs.add(pair);
    for (const set of [group.products, group.pairs])
      for (const key of [...set].sort(sort).slice(10)) set.delete(key);
    group.participants.push({
      organizationId: org.organizationId,
      consentRevision: org.consentRevision,
      lineageIds: [...used].sort(sort),
    });
    group.expires = Math.min(group.expires, expires);
    groups.set(org.independentBusinessId, group);
  }
  const segments = ALL_VERTICALS.flatMap((vertical) => {
    // Related accounts cannot put one independent business into multiple segments.
    const eligible = [...groups.values()].filter(
      (g) => g.verticals.size === 1 && g.verticals.has(vertical),
    );
    if (eligible.length < 21) return [];
    const votes = new Map<string, number>();
    for (const group of eligible)
      for (const key of [...group.products, ...group.pairs])
        votes.set(key, (votes.get(key) ?? 0) + 1);
    const items = [...votes]
      .filter(([, n]) => n - 1 >= 10 && eligible.length - n - 1 >= 10)
      .sort(([a], [b]) => sort(a, b))
      .slice(0, 20)
      .map(([key]): CohortItem => ({
        productIds: key.split(':'),
        reason: 'eligible_industry_procurement',
      }));
    if (!items.length) return [];
    return [
      {
        vertical,
        items,
        expiresAt: new Date(Math.min(...eligible.map((g) => g.expires))).toISOString(),
        participants: eligible
          .flatMap((g) => g.participants)
          .sort((a, b) => sort(a.organizationId, b.organizationId)),
      },
    ];
  });
  return {
    policyVersion: COHORT_POLICY,
    quarter: batch.quarter,
    sourceRevision: batch.sourceRevision,
    segments,
  };
}
