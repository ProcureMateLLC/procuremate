import { z } from 'zod';
import type { ClipReading } from './clip-recognition';

/** Negotiated separately from the installed Helper's strict room-catalog-v1 reply. */
export const STOCK_QUANTITY_CONTRACT = 'room-catalog-v2';
/**
 * The counted policy's tag for the quantity rules below (`measuredStockQuantity`,
 * `agreesWithStockTransition`, `normalizeStockQuantity`) and for what the route
 * does with their answer: bump it by hand whenever either changes what it accepts.
 * The Python replica (`CountedCatalogClipContract` in agent/scripts/clip_contract.py)
 * reads it from the generated fixture. v2 (WS4-T2) keeps the product and its room-list
 * choice when only the count cannot be checked; v1 turned that movement into a
 * nameless question.
 */
export const STOCK_QUANTITY_RULE = 'printed-drink-pack-checked-transition-keeps-identity-v2';
const MAX_CAMERA_QUANTITY = 10_000;
const count = z.number().int().min(0).max(MAX_CAMERA_QUANTITY);

export const quantityEvidenceSchema = z
  .object({
    kind: z.enum(['individual', 'beverage_pack']),
    packages_moved: count.min(1),
    units_per_package: count.min(1),
    label_text: z.string().trim().max(1200),
    before: count.nullable(),
    after: count.nullable(),
  })
  .strict();

export type QuantityEvidence = z.infer<typeof quantityEvidenceSchema>;

export const QUANTITY_EVIDENCE_JSON_SCHEMA = {
  anyOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['individual', 'beverage_pack'] },
        packages_moved: { type: 'integer', minimum: 1, maximum: MAX_CAMERA_QUANTITY },
        units_per_package: { type: 'integer', minimum: 1, maximum: MAX_CAMERA_QUANTITY },
        label_text: { type: 'string' },
        before: {
          anyOf: [{ type: 'integer', minimum: 0, maximum: MAX_CAMERA_QUANTITY }, { type: 'null' }],
        },
        after: {
          anyOf: [{ type: 'integer', minimum: 0, maximum: MAX_CAMERA_QUANTITY }, { type: 'null' }],
        },
      },
      required: ['kind', 'packages_moved', 'units_per_package', 'label_text', 'before', 'after'],
    },
    { type: 'null' },
  ],
} as const;

export const QUANTITY_PROMPT = `
Also give quantity_evidence for each movement. Count distinct physical objects,
not reflections, repeated frames, hands, label drawings or an object being shown
to the lens. Track the same object through the clip. Do not report its crossing
twice. Separate genuine take/return actions even when the product is the same.
For individual items, kind is individual, packages_moved and product.quantity
are the number actually moved, units_per_package is 1, and label_text is empty.
A deodorant stick is each; a bottle of vitamins, water or cologne is one bottle.
Tablets, servings, weight and fluid volume inside one container are never stock
units. Do not assume one item when the hand or shelf hides how many moved.
For a SEALED multipack of drinks, kind is beverage_pack. packages_moved and
product.quantity count the outer packs moved. units_per_package is the bottle,
can or individual drink-carton count READ on that pack. Copy that exact count
phrase into label_text AND visible_text; product.package_type names those inner
bottles, cans or cartons. product.size is each drink's printed net size when
readable. Our code multiplies the packs by their printed count. Never use a
weight, volume, tablet count or catalog guess as a multiplier. For an opened or
partly empty pack, count only independently visible drink units as individual;
if their quantity is uncertain, quantity_evidence is null.
before and after are this product's total stock units in the outlined storage
area immediately before and after THIS crossing. Count them only when the whole
relevant shelf is clearly visible at both moments; otherwise both are null.
Use bottles inside sealed drink packs for these totals. Do not use the room
list as a starting count. Their difference must agree with the moved stock units.
When any moved quantity is unreadable or uncertain, quantity_evidence is null;
keep the movement so a person can resolve it instead of inventing a number.
`;

type Product = NonNullable<ClipReading['movements'][number]['product']>;

function labelWords(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Only explicit package-count phrases; "20 fl oz" and "60 tablets" are not counts. */
export function printedPackCount(label: string): number | null {
  const text = labelWords(label);
  const values = new Set<number>();
  for (const pattern of [
    /\b([1-9][0-9]*)\s*-?\s*(?:packs?|pk|bottles?|cans?|cartons?)\b/g,
    /\bpack\s+of\s+([1-9][0-9]*)\b/g,
    /\b([1-9][0-9]*)\s*[x×]\s*[0-9]+(?:\.[0-9]+)?\s*(?:fl\.?\s*oz|oz|ml|l)\b/g,
  ]) {
    for (const match of text.matchAll(pattern)) values.add(Number(match[1]));
  }
  return values.size === 1 ? [...values][0]! : null;
}

/** Shared by provider parsing and result ingest; arithmetic never trusts a model total. */
export function measuredStockQuantity(
  evidence: QuantityEvidence,
  product: Pick<Product, 'package_type' | 'visible_text'>,
): number | null {
  if (evidence.kind === 'individual') {
    if (evidence.units_per_package !== 1 || evidence.label_text !== '') return null;
  } else if (
    !['bottle', 'can', 'carton'].includes(product.package_type) ||
    evidence.units_per_package < 2 ||
    !evidence.label_text ||
    !labelWords(product.visible_text).includes(labelWords(evidence.label_text)) ||
    printedPackCount(evidence.label_text) !== evidence.units_per_package
  ) {
    return null;
  }
  const units = evidence.packages_moved * evidence.units_per_package;
  return Number.isSafeInteger(units) && units >= 1 && units <= MAX_CAMERA_QUANTITY ? units : null;
}

export function agreesWithStockTransition(
  evidence: QuantityEvidence,
  quantity: number,
  direction: 'removed' | 'added' | 'uncertain',
): boolean {
  if (direction === 'uncertain') return false;
  if (evidence.before === null || evidence.after === null) {
    return evidence.before === null && evidence.after === null;
  }
  return evidence.after - evidence.before === (direction === 'removed' ? -quantity : quantity);
}

/** The provider counts outer packs; everything downstream counts actual stock units. */
export function normalizeStockQuantity(
  evidence: QuantityEvidence | null,
  product: Product | null,
  direction: 'removed' | 'added' | 'uncertain',
): Product | null {
  if (!evidence || product?.quantity !== evidence.packages_moved) return null;
  const quantity = measuredStockQuantity(evidence, product);
  if (quantity === null || !agreesWithStockTransition(evidence, quantity, direction)) return null;
  return { ...product, quantity };
}
