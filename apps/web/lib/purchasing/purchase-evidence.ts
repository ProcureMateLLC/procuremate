import 'server-only';
import { recordRestockMetric } from '@/lib/observability/restock';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { assertQuantity, MINOR_PATTERN, type Database } from '@procuremate/shared-types';

export const PURCHASE_CONTRACT_VERSION = 'restock-v2-binding-2026-10-25-draft.1';
const minor = z.string().regex(MINOR_PATTERN);
const text = z.string().trim().min(1).max(300);
const unit = text.max(100);
const quantity = z.string().refine((value) => {
  try {
    assertQuantity(value);
    return true;
  } catch {
    return false;
  }
}, 'Expected an exact nonnegative quantity with supported precision');
const money = z.strictObject({
  amountMinor: minor,
  currency: z.string().regex(/^[A-Z]{3}$/),
  exponent: z.number().int().min(0).max(18),
});
const allocation = z.strictObject({
  evidenceLineId: text.max(150),
  amountMinor: minor,
  quantity: quantity.nullable(),
  orderLineId: z.uuid().nullable(),
  inventoryChangeId: z.uuid().nullable(),
});
const mapping = z.strictObject({
  supplier: text,
  listingId: text,
  variant: text,
  listingUnit: unit,
  trackingUnit: unit,
  numerator: z.string().regex(/^[1-9]\d{0,37}$/),
  denominator: z.string().regex(/^[1-9]\d{0,37}$/),
});

const fact = z
  .strictObject({
    lineId: text.max(150),
    measureKind: z.enum([
      'order_commitment',
      'verified_purchase',
      'supplier_credit',
      'cash_settlement',
      'cash_refund',
    ]),
    money,
    amountBasis: z.enum(['merchandise_net', 'gross', 'cash']),
    quantity: quantity.nullable(),
    unit: unit.nullable(),
    inventoryItemId: z.uuid().nullable(),
    itemName: text.nullable(),
    vendorName: text.nullable(),
    category: text.nullable(),
    originalEventId: z.uuid().nullable(),
    merchandiseMinor: minor.nullable(),
    adjustments: z
      .array(
        z.strictObject({
          kind: z.enum(['line_discount', 'document_discount', 'tax', 'shipping', 'fee']),
          amountMinor: minor,
        }),
      )
      .max(100),
    allocations: z.array(allocation).max(1000),
    unallocatedMinor: minor,
    mapping: mapping.nullable(),
  })
  .superRefine((value, ctx) => {
    // Zod can run refinements after a child regex issue; never BigInt an invalid draft.
    if (
      ![
        value.money.amountMinor,
        value.unallocatedMinor,
        ...value.allocations.map((entry) => entry.amountMinor),
        ...value.adjustments.map((entry) => entry.amountMinor),
        ...(value.merchandiseMinor === null ? [] : [value.merchandiseMinor]),
      ].every((entry) => MINOR_PATTERN.test(entry))
    )
      return;
    const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
    const amount = BigInt(value.money.amountMinor);
    const credit = value.measureKind === 'supplier_credit' || value.measureKind === 'cash_refund';
    if ((credit || amount < 0n) && !value.originalEventId)
      invalid('Amendments require the original financial fact');
    if (credit && amount > 0n) invalid('Credits and refunds must be nonpositive');
    if (
      (value.measureKind === 'cash_settlement' || value.measureKind === 'cash_refund') !==
      (value.amountBasis === 'cash')
    ) {
      invalid('Cash settlement and purchase evidence are separate measures');
    }
    if (value.quantity !== null && value.unit === null) invalid('Known quantity requires its unit');
    if (value.mapping && (!value.inventoryItemId || value.mapping.trackingUnit !== value.unit)) {
      invalid('A mapping must reference the exact inventory product and tracking unit');
    }
    const total = value.allocations.reduce(
      (sum, entry) => sum + BigInt(entry.amountMinor),
      BigInt(value.unallocatedMinor),
    );
    if (total !== amount) invalid('Allocations must conserve the exact amount');
    if (
      [value.unallocatedMinor, ...value.allocations.map((entry) => entry.amountMinor)].some(
        (entry) => BigInt(entry) * amount < 0n || (amount === 0n && BigInt(entry) !== 0n),
      )
    )
      invalid('Allocation sign differs from financial fact');
    // Decimal strings have at most 18 places; scale in integers instead of Number.
    const quantityUnits = (entry: string) => {
      const [whole, fraction = ''] = entry.split('.');
      return BigInt(`${whole}${fraction.padEnd(18, '0')}`);
    };
    const knownAllocations = value.allocations.flatMap((entry) =>
      entry.quantity === null ? [] : [entry.quantity],
    );
    try {
      knownAllocations.forEach(assertQuantity);
      if (value.quantity !== null) assertQuantity(value.quantity);
      if (
        knownAllocations.length &&
        (value.quantity === null ||
          knownAllocations.reduce((sum, entry) => sum + quantityUnits(entry), 0n) >
            quantityUnits(value.quantity))
      ) {
        invalid('Allocation quantity exceeds known quantity');
      }
    } catch {
      /* Child quantity validators already describe malformed decimals. */
    }
    if (value.merchandiseMinor !== null) {
      const gross = value.adjustments.reduce(
        (sum, entry) => sum + BigInt(entry.amountMinor),
        BigInt(value.merchandiseMinor),
      );
      if (value.amountBasis !== 'gross' || gross !== amount)
        invalid('Gross amount does not reconcile');
    }
  });

/** No tenant field: the database resolves the authenticated session and capability. */
export const purchaseEvidenceSchema = z
  .strictObject({
    version: z.literal(PURCHASE_CONTRACT_VERSION),
    source: z.strictObject({
      provider: z.literal('manual'),
      connectionId: z.null(),
      objectId: text,
      revision: text.max(100),
    }),
    evidence: z.strictObject({
      documentId: text,
      documentType: z.enum(['invoice', 'receipt', 'credit_note', 'payment_statement', 'other']),
      invoiceId: z.uuid().nullable(),
      transformVersion: text.max(100),
    }),
    businessDate: z.iso.date(),
    occurredAt: z.iso.datetime({ precision: null }).nullable(),
    buyerUserId: z.uuid().nullable(),
    eligibility: z.strictObject({
      ownAnalytics: z.boolean(),
      ownPersonalization: z.boolean(),
      crossOrg: z.literal(false),
      modelTraining: z.literal(false),
    }),
    facts: z.array(fact).min(1).max(1000),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.facts.map((entry) => entry.lineId)).size !== value.facts.length) {
      ctx.addIssue({ code: 'custom', message: 'Unique financial line IDs required' });
    }
    const precisions = new Map<string, number>();
    for (const entry of value.facts) {
      const previous = precisions.get(entry.money.currency);
      if (previous !== undefined && previous !== entry.money.exponent) {
        ctx.addIssue({ code: 'custom', message: 'Conflicting currency precision' });
      }
      precisions.set(entry.money.currency, entry.money.exponent);
    }
  });

export type PurchaseEvidenceInput = z.infer<typeof purchaseEvidenceSchema>;
const receiptSchema = z.strictObject({
  version: z.literal(1),
  claimId: z.uuid(),
  evidenceId: z.uuid(),
  projectionId: z.uuid(),
  events: z.array(z.strictObject({ lineId: text.max(150), eventId: z.uuid() })).min(1),
});
export type PurchaseEvidenceReceipt = z.infer<typeof receiptSchema>;

/** Atomic financial posting. Never calls an inventory writer, payment API or source processor. */
export async function postPurchaseEvidenceV1(
  sb: Pick<SupabaseClient<Database>, 'rpc'>,
  input: unknown,
): Promise<PurchaseEvidenceReceipt> {
  const started = performance.now();
  try {
    const parsed = purchaseEvidenceSchema.parse(input);
    parsed.facts.sort((a, b) => (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0));
    if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > 1_048_576)
      throw new Error('Purchase evidence is too large');
    const { data, error } = await sb.rpc('post_purchase_evidence_v1', { p_input: parsed });
    if (error) throw new Error(error.message);
    const receipt = receiptSchema.parse(data);
    recordRestockMetric({
      stage: 'purchase_post',
      outcome: 'success',
      durationMs: performance.now() - started,
      rows: receipt.events.length,
    });
    return receipt;
  } catch (error) {
    recordRestockMetric({
      stage: 'purchase_post',
      outcome: error instanceof z.ZodError ? 'invalid' : 'unavailable',
      durationMs: performance.now() - started,
    });
    throw error;
  }
}
