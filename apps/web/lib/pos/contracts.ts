import { z } from 'zod';
import { assertMoney, assertQuantity } from '@procuremate/shared-types';

export const POS_SHADOW_VERSION = 'pos-shadow-v1';
const text = z.string().trim().min(1).max(200);
const integer = z.string().regex(/^(?:0|[1-9]\d{0,37})$/);
const positive = z.string().regex(/^[1-9]\d{0,37}$/);
const quantity = z.string().refine((v) => {
  try {
    assertQuantity(v.startsWith('-') ? v.slice(1) : v);
    return v !== '-0';
  } catch {
    return false;
  }
}, 'Canonical exact quantity required');
const instant = z.iso.datetime({ offset: true });
const money = z
  .strictObject({ amountMinor: z.string(), currency: z.string(), exponent: z.number() })
  .refine((v) => {
    try {
      assertMoney(v);
      return true;
    } catch {
      return false;
    }
  }, 'Exact source money required');

/** Room is the existing stock pool. This declaration never activates a writer. */
export const stockAuthoritySchema = z.strictObject({
  mode: z.enum(['movement_derived', 'upstream_count_reconciled']),
  productId: z.uuid(),
  roomId: z.uuid(),
  mappingVersion: text,
  anchor: z
    .strictObject({
      quantity: integer,
      asOf: instant,
      providerWatermark: text,
      verifiedBy: z.uuid(),
      evidenceId: z.uuid(),
    })
    .nullable(),
});
const mapping = z.strictObject({
  catalogItemId: text,
  variantKey: text,
  inventoryItemId: z.uuid(),
  productId: z.uuid(),
  roomId: z.uuid(),
  version: text,
  verifiedBy: z.uuid(),
  conversion: z.strictObject({
    fromUnit: text,
    toUnit: text,
    numerator: positive,
    denominator: positive,
    evidenceId: text,
  }),
});
export const posLineSchema = z.strictObject({
  id: text,
  catalogItemId: text.nullable(),
  variantKey: text.nullable(),
  label: text,
  quantity: quantity.nullable(),
  unit: text.nullable(),
  unsupported: z.enum(['recipe', 'modifier']).nullable(),
  mapping: mapping.nullable(),
  authority: stockAuthoritySchema.nullable(),
});

/** Complete authoritative object snapshot, not a webhook/payment delta. No tenant input. */
export const posSnapshotSchema = z
  .strictObject({
    version: z.literal(POS_SHADOW_VERSION),
    objectId: text,
    kind: z.enum(['sale', 'physical_return', 'financial_refund', 'maintained_count']),
    state: z.enum(['active', 'voided']),
    revision: z.strictObject({ id: text, sequence: integer.nullable() }),
    occurredAt: instant.nullable(),
    businessDate: z.iso.date().nullable(),
    transformVersion: text,
    amount: money.nullable(),
    eligibility: z.strictObject({
      ownAnalytics: z.boolean(),
      ownPersonalization: z.boolean(),
      crossOrg: z.literal(false),
      modelTraining: z.literal(false),
    }),
    lines: z.array(posLineSchema).max(500),
  })
  .superRefine((v, ctx) => {
    if (new Set(v.lines.map((l) => l.id)).size !== v.lines.length)
      ctx.addIssue({ code: 'custom', message: 'Unique source line IDs required' });
    if (JSON.stringify(v).length > 262144)
      ctx.addIssue({ code: 'custom', message: 'POS snapshot exceeds the evidence limit' });
  })
  .transform((v) => ({
    ...v,
    lines: v.lines.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  }));

/** Supplied by P14 after source authentication, never by a browser/provider payload. */
export const posSourceContextSchema = z.strictObject({
  organizationId: z.uuid(),
  provider: z.enum(['clover', 'square', 'toast']),
  connectionId: z.uuid(),
  sourceReceiptId: z.uuid(),
});
export type PosSnapshot = z.infer<typeof posSnapshotSchema>;
export type PosLine = z.infer<typeof posLineSchema>;
export type StockAuthority = z.infer<typeof stockAuthoritySchema>;
export type PosSourceContext = z.infer<typeof posSourceContextSchema>;
export type PosObservation = PosSourceContext & {
  id: string;
  ingestedAt: string;
  snapshot: PosSnapshot;
};
