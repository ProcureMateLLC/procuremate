import { z } from 'zod';
import { convertQuantity, type InvoiceDocumentV2 } from '@procuremate/shared-types';
import { reconcileInvoice } from '@/lib/claude/invoice-reconcile';
import { invoiceDocumentSchema, normalizeInvoiceDocument } from './invoice-document';
import { financialTargetSchema } from './purchase-review-financial';

// Private web review metadata. The installed InvoiceDocumentV2 contract is unchanged.
export const reviewPurposeSchema = z.enum([
  'financial_document',
  'order_confirmation',
  'shipment',
  'cancellation',
]);
export type ReviewPurpose = z.infer<typeof reviewPurposeSchema>;
export const reviewChoiceSchema = z.strictObject({
  lineId: z.string().min(1).max(100),
  inventoryItemId: z.uuid().nullable(),
  // Draft choices may still be incomplete; conversion is validated before posting.
  numerator: z.string().max(38),
  denominator: z.string().max(38),
  financialEventId: z.uuid().nullable().optional(),
  // Private review draft amount; exact minor units are derived on confirmation.
  orderAmount: z.string().max(80).optional(),
  refundUnallocatedAmount: z.string().max(80).optional(),
  refundAllocations: z
    .array(
      z.strictObject({
        targetEventId: z.uuid(),
        amount: z.string().max(80),
      }),
    )
    .max(1000)
    .optional(),
});
export type ReviewChoice = z.infer<typeof reviewChoiceSchema>;
export const reviewProductSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  unit: z.string(),
  room: z.string(),
  canonicalItemId: z.uuid(),
  category: z.string().nullable(),
});
export type ReviewProduct = z.infer<typeof reviewProductSchema>;
export const reviewMappingSchema = z.strictObject({
  lineId: z.string(),
  evidenceId: z.uuid(),
  product: reviewProductSchema,
  supplier: z.string(),
  sku: z.string(),
  variant: z.string(),
  listingUnit: z.string(),
  numerator: z.string().regex(/^[1-9]\d{0,37}$/),
  denominator: z.string().regex(/^[1-9]\d{0,37}$/),
});
export type ReviewMapping = z.infer<typeof reviewMappingSchema>;
export const reviewDraftSchema = z.strictObject({
  id: z.uuid(),
  revision: z.number().int().positive(),
  state: z.enum(['pending', 'rejected', 'confirmed', 'linked', 'needs_review']),
  sourcePath: z.string(),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  original: invoiceDocumentSchema,
  document: invoiceDocumentSchema,
  choices: z.array(reviewChoiceSchema),
  checkedSource: z.boolean(),
  paymentEvidenceChecked: z.boolean().optional(),
  purpose: reviewPurposeSchema.optional(),
  sourceKind: z
    .enum([
      'invoice',
      'receipt',
      'order_confirmation',
      'shipment',
      'cancellation',
      'credit',
      'unknown',
    ])
    .nullable()
    .optional(),
  result: z.record(z.string(), z.unknown()).nullable(),
  updatedAt: z.string(),
  personalization: z
    .strictObject({ enabled: z.boolean(), available: z.boolean() })
    .nullable()
    .optional(),
});
export type ReviewDraft = z.infer<typeof reviewDraftSchema>;
export const reviewContextSchema = z.strictObject({
  draft: reviewDraftSchema,
  mappings: z.array(reviewMappingSchema),
  products: z.array(reviewProductSchema),
  moreProducts: z.boolean(),
  financialTargets: z.array(financialTargetSchema).optional(),
});
export type ReviewContext = z.infer<typeof reviewContextSchema>;
export const reviewSummarySchema = z.strictObject({
  id: z.uuid(),
  state: reviewDraftSchema.shape.state,
  supplier: z.string().nullable(),
  date: z.string().nullable(),
  gross: z.string().nullable(),
  currency: z.string().nullable(),
  updatedAt: z.string(),
});
export const reviewListSchema = z.strictObject({
  reviews: z.array(reviewSummarySchema),
  next: z.uuid().nullable(),
});
const writeBase = { id: z.uuid(), requestId: z.uuid(), revision: z.number().int().min(0) };
const edit = {
  document: invoiceDocumentSchema,
  choices: z.array(reviewChoiceSchema).max(1000),
  checkedSource: z.boolean(),
  paymentEvidenceChecked: z.boolean().optional(),
  purpose: reviewPurposeSchema.optional(),
};
export const reviewRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    ...writeBase,
    action: z.literal('create'),
    sourcePath: z.string().max(512),
    document: invoiceDocumentSchema,
  }),
  z.strictObject({ ...writeBase, ...edit, action: z.literal('save') }),
  z.strictObject({
    ...writeBase,
    ...edit,
    action: z.literal('confirm'),
    distinctPurchase: z.boolean(),
    linkClaimId: z.uuid().nullable(),
  }),
  z.strictObject({ ...writeBase, action: z.literal('reject') }),
  z.strictObject({
    id: z.uuid(),
    action: z.literal('personalization'),
    requestId: z.uuid(),
    enabled: z.boolean(),
    expectedEnabled: z.boolean(),
  }),
]);
export type ReviewRequest = z.infer<typeof reviewRequestSchema>;

/** Recompute trust from editable source fields; the browser cannot assert it. */
export function reviewDocument(input: InvoiceDocumentV2): InvoiceDocumentV2 {
  const source = {
    document_type: input.document_type,
    vendor_name: input.vendor_name,
    invoice_date: input.invoice_date,
    invoice_number: input.invoice_number,
    currency: input.currency,
    amounts: input.amounts,
    adjustments: input.adjustments,
    lines: input.lines,
  };
  const { input_truncated, ...capture } = input.completeness;
  const normalized = normalizeInvoiceDocument(
    { ...source, completeness: capture },
    input_truncated,
  );
  // Unresolved raw values remain evidence until their specific field has been corrected.
  normalized.unsupported_fields = input.unsupported_fields
    .filter((entry) => {
      const value = entry.path
        .split('.')
        .reduce<unknown>(
          (current, key) =>
            current !== null && typeof current === 'object'
              ? (current as Record<string, unknown>)[key]
              : undefined,
          normalized,
        );
      return value === null || value === undefined;
    })
    .concat(normalized.unsupported_fields);
  return { ...normalized, trust: reconcileInvoice(normalized) };
}

export function resolveReviewLines(
  document: InvoiceDocumentV2,
  choices: ReviewChoice[],
  mappings: ReviewMapping[],
  products: ReviewProduct[],
) {
  return document.lines.map((line) => {
    const choice = choices.find((entry) => entry.lineId === line.id);
    const candidates = mappings.filter(
      (entry) =>
        entry.lineId === line.id &&
        entry.supplier.trim().toLowerCase() === document.vendor_name?.trim().toLowerCase() &&
        entry.sku === line.product.sku &&
        entry.variant === line.product.variant &&
        entry.listingUnit === line.unit,
    );
    const unique = new Map(
      candidates.map((entry) => [
        `${entry.product.id}:${entry.numerator}:${entry.denominator}`,
        entry,
      ]),
    );
    const match = unique.size === 1 ? [...unique.values()][0] : undefined;
    const selected = choice
      ? products.find((entry) => entry.id === choice.inventoryItemId)
      : match?.product;
    const ratio = choice ?? match;
    let quantity: string | null = null;
    let issue: string | null = null;
    if (choice?.inventoryItemId === null) {
      // Explicitly unallocated is a valid financial fact, never a fake product.
    } else if (!selected || !ratio || !line.unit) {
      issue = 'Choose the exact product and units, or keep this line unallocated.';
    } else {
      try {
        if (!/^[1-9]\d{0,37}$/.test(ratio.numerator) || !/^[1-9]\d{0,37}$/.test(ratio.denominator))
          throw new Error('Explicit pack conversion required');
        const canonicalQuantity = line.quantity?.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1') ?? null;
        quantity = convertQuantity(canonicalQuantity, line.unit, selected.unit, {
          fromUnit: line.unit,
          toUnit: selected.unit,
          numerator: ratio.numerator,
          denominator: ratio.denominator,
          evidenceId: match?.evidenceId ?? 'operator-review',
        });
      } catch {
        issue = 'Check the quantity and exact pack conversion.';
      }
    }
    return {
      line,
      choice,
      product: selected ?? null,
      ratio: ratio ?? null,
      quantity,
      issue,
      matched: !choice && !!match && !issue,
    };
  });
}
