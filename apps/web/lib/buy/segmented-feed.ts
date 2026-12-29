import { z } from 'zod';
import { getVerticalConfig, type Vertical } from '@procuremate/shared-types';
import type { CoPurchaseSuggestion } from './co-purchase';
import type { loadApprovedCohort } from './cohort-build';
import { nextSpendDay } from '@/lib/reports/spend-scope';

export const DISCOVERY_VERSION = 'segmented-discovery-v1';
const instant = z.iso.datetime({ offset: true });
/** Presentation input only. P23 owns identity, compatibility, curated approval and
 * source eligibility; this consumer does not generate relationships or offers. */
export const discoveryContextSchema = z.strictObject({
  organizationId: z.uuid(),
  snapshotId: z.uuid(),
  sourceVersion: z.string().min(1).max(100),
  expiresAt: instant,
  products: z
    .array(
      z.strictObject({
        productId: z.uuid(),
        displayName: z.string().trim().min(1).max(200),
        category: z.string().max(100).nullable(),
        inventoryItemId: z.uuid().nullable(),
        identityEvidenceId: z.string().min(1).max(200),
        compatibilityEvidenceId: z.string().min(1).max(200),
        eligible: z.boolean(),
      }),
    )
    .max(200),
  related: z
    .array(
      z.strictObject({
        productId: z.uuid(),
        approvalId: z.uuid(),
        relationship: z.enum([
          'exact_alternative',
          'compatible_substitute',
          'accessory',
          'complement',
        ]),
        explanation: z.string().trim().min(1).max(500),
      }),
    )
    .max(100),
  curatedIndustry: z.array(z.strictObject({ productId: z.uuid(), approvalId: z.uuid() })).max(100),
});
export type DiscoveryContext = z.infer<typeof discoveryContextSchema>;
export type DiscoverySectionId = 'related' | 'team' | 'industry';
export interface DiscoveryItem {
  productId: string;
  displayName: string;
  category: string | null;
  inventoryItemId: string | null;
  label: string;
  explanation: string;
  evidenceHref: string | null;
  confirmedPurchaseId: string | null;
}
export interface DiscoverySection {
  id: DiscoverySectionId;
  version: string;
  expiresAt: string;
  items: DiscoveryItem[];
}
export interface DiscoverySnapshot {
  organizationId: string;
  snapshotId: string;
  checkedAt: string;
  rankingVersion: typeof DISCOVERY_VERSION;
  sections: DiscoverySection[];
  unavailable: DiscoverySectionId[];
}
const titles: Record<DiscoverySectionId, string> = {
  related: 'Related products',
  team: 'Bought together by your team',
  industry: 'Industry suggestions',
};
export const discoveryTitle = (id: DiscoverySectionId) => titles[id];

/** No monetary/stock/quantity fields: an unpriced suggestion uses the existing
 * explicit store-search flow. It is never adapted into a fabricated ShopCardVM. */
export function buildSegmentedFeed(input: {
  context: DiscoveryContext;
  organizationId: string;
  vertical: Vertical;
  now: string;
  team: readonly CoPurchaseSuggestion[];
  teamWindow: { start: string; end: string };
  industry: Awaited<ReturnType<typeof loadApprovedCohort>>;
  seedIds: readonly string[];
  alreadyPresentedProductIds?: readonly string[];
  hiddenProductIds?: readonly string[];
  unavailable?: DiscoverySectionId[];
}): DiscoverySnapshot {
  const frame = discoveryContextSchema.parse(input.context),
    time = Date.parse(instant.parse(input.now));
  if (frame.organizationId !== input.organizationId) throw Error('Discovery tenant mismatch');
  const result: DiscoverySnapshot = {
    organizationId: frame.organizationId,
    snapshotId: frame.snapshotId,
    checkedAt: input.now,
    rankingVersion: DISCOVERY_VERSION,
    sections: [],
    unavailable: input.unavailable ?? [],
  };
  if (Date.parse(frame.expiresAt) <= time) return result;
  const products = new Map(frame.products.map((p) => [p.productId, p]));
  if (products.size !== frame.products.length) throw Error('Conflicting discovery identity');
  const seen = new Set([
    ...input.seedIds,
    ...(input.alreadyPresentedProductIds ?? []),
    ...(input.hiddenProductIds ?? []),
  ]);
  const item = (
    productId: string,
    fields: Pick<DiscoveryItem, 'label' | 'explanation' | 'evidenceHref' | 'confirmedPurchaseId'>,
  ): DiscoveryItem | null => {
    const p = products.get(productId);
    if (!p?.eligible || seen.has(productId)) return null;
    seen.add(productId);
    return {
      productId,
      displayName: p.displayName,
      category: p.category,
      inventoryItemId: p.inventoryItemId,
      ...fields,
    };
  };
  const related = frame.related.flatMap((r) => {
    const label = {
      exact_alternative: 'Curated exact-product alternative',
      compatible_substitute: 'Curated compatible substitute',
      accessory: 'Curated accessory',
      complement: 'Curated complement',
    }[r.relationship];
    const row = item(r.productId, {
      label,
      explanation: r.explanation,
      evidenceHref: null,
      confirmedPurchaseId: null,
    });
    return row ? [row] : [];
  });
  if (related.length)
    result.sections.push({
      id: 'related',
      version: frame.snapshotId + ':' + frame.sourceVersion,
      expiresAt: frame.expiresAt,
      items: related,
    });
  z.iso.date().parse(input.teamWindow.start);
  z.iso.date().parse(input.teamWindow.end);
  if (input.teamWindow.start >= input.teamWindow.end) throw Error('Invalid team evidence window');
  const team = input.team.flatMap((r) => {
    const evidence = r.evidencePurchaseIds[0];
    if (!evidence || !r.counts.together || !products.has(r.productId)) return [];
    z.uuid().parse(evidence);
    const query = new URLSearchParams({
      product: r.productId,
      period: 'custom',
      start: input.teamWindow.start,
      end: nextSpendDay(input.teamWindow.end, -1),
      timezone: 'UTC',
      buyer: 'team',
    });
    const row = item(r.productId, {
      label: 'Verified team procurement',
      explanation: r.explanation,
      evidenceHref: '/reports/spend?' + query.toString(),
      confirmedPurchaseId: evidence,
    });
    return row ? [row] : [];
  });
  if (team.length)
    result.sections.push({
      id: 'team',
      version: frame.snapshotId + ':' + input.team.map((r) => r.policyVersion).join('|'),
      expiresAt: frame.expiresAt,
      items: team,
    });
  const industry: DiscoveryItem[] = [];
  const release = input.industry;
  const usable = release?.vertical === input.vertical && Date.parse(release.expiresAt) > time;
  if (usable)
    for (const candidate of release.items) {
      // A pair needs the seed in this organization's current context; it is not a replacement claim.
      const ids =
        candidate.productIds.length === 1
          ? candidate.productIds
          : candidate.productIds.some((id) => input.seedIds.includes(id))
            ? candidate.productIds.filter((id) => !input.seedIds.includes(id))
            : [];
      for (const id of ids) {
        const row = item(id, {
          label: 'Eligible industry procurement',
          explanation: `Eligible procurement evidence for ${getVerticalConfig(input.vertical).displayName}, ${release.quarter}.`,
          evidenceHref: null,
          confirmedPurchaseId: null,
        });
        if (row) industry.push(row);
      }
    }
  for (const r of frame.curatedIndustry) {
    const row = item(r.productId, {
      label: 'Curated for ' + getVerticalConfig(input.vertical).displayName,
      explanation: 'A reviewed industry suggestion, not a claim about customer purchasing.',
      evidenceHref: null,
      confirmedPurchaseId: null,
    });
    if (row) industry.push(row);
  }
  if (industry.length)
    result.sections.push({
      id: 'industry',
      version: frame.snapshotId + ':' + (usable ? release.releaseId : 'curated'),
      expiresAt:
        usable && Date.parse(release.expiresAt) < Date.parse(frame.expiresAt)
          ? release.expiresAt
          : frame.expiresAt,
      items: industry,
    });
  return result;
}
export interface DiscoveryCursor {
  version: string;
  offset: number;
}
/** A bounded snapshot already lives on the page. Load more performs no IO/research. */
export function discoveryPage(
  section: DiscoverySection,
  cursor: DiscoveryCursor | null = null,
  size = 6,
) {
  if (!Number.isInteger(size) || size < 1 || size > 24) throw Error('Invalid discovery page size');
  if (
    cursor &&
    (cursor.version !== section.version ||
      !Number.isInteger(cursor.offset) ||
      cursor.offset < 0 ||
      cursor.offset > section.items.length)
  )
    throw Error('Discovery snapshot changed; refresh');
  const offset = cursor?.offset ?? 0,
    end = Math.min(section.items.length, offset + size);
  return {
    items: section.items.slice(offset, end),
    next: end < section.items.length ? { version: section.version, offset: end } : null,
  };
}
