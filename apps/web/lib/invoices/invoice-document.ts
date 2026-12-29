import { z } from 'zod';
import type { InvoiceDocumentDraft, InvoiceDocumentV2 } from '@procuremate/shared-types';
import { normalizeVendorName } from './vendor';

export class InvoiceReviewRequired extends Error {
  constructor(
    message = 'This document needs review. Review it on the web or enter the items and their counting units manually.',
  ) {
    super(message);
    this.name = 'InvoiceReviewRequired';
  }
}

const sourceText = z.string().trim().max(500).nullable();
const sourceAmount = z.string().trim().max(100).nullable();
const adjustment = z.strictObject({
  kind: z.enum(['discount', 'tax', 'shipping', 'fee']),
  amount: sourceAmount,
});
const completeness = z.strictObject({
  all_lines_visible: z.boolean().nullable(),
  page_count: z.number().int().min(1).max(10000).nullable(),
  pages_read: z.number().int().min(0).max(10000).nullable(),
  declared_line_count: z.number().int().min(0).max(10000).nullable(),
});

/** Provider data only: no authority, trust, policy or tool instructions can be supplied here. */
export const invoiceSourceSchema = z.strictObject({
  document_type: z.enum(['invoice', 'receipt', 'credit_note', 'statement', 'unknown']),
  vendor_name: sourceText,
  invoice_date: sourceText,
  invoice_number: sourceText,
  currency: sourceText,
  amounts: z.strictObject({
    subtotal: sourceAmount,
    gross: sourceAmount,
    balance_due: sourceAmount,
    paid_amount: sourceAmount,
  }),
  adjustments: z.array(adjustment).max(100),
  lines: z
    .array(
      z.strictObject({
        id: z.string().trim().min(1).max(100),
        description: z.string().trim().min(1).max(1000),
        quantity: sourceAmount,
        unit: sourceText,
        unit_price: sourceAmount,
        amount: sourceAmount,
        adjustments: z.array(adjustment).max(100),
        product: z.strictObject({ sku: sourceText, brand: sourceText, variant: sourceText }),
      }),
    )
    .max(1000),
  completeness,
});
export type InvoiceDocumentSource = z.infer<typeof invoiceSourceSchema>;

export const invoiceDocumentSchema: z.ZodType<InvoiceDocumentV2> = invoiceSourceSchema.extend({
  version: z.literal('invoice-document-v2'),
  authority: z.literal('draft'),
  currency_exponent: z.number().int().min(0).max(18).nullable(),
  completeness: completeness.extend({ input_truncated: z.boolean() }),
  unsupported_fields: z.array(z.strictObject({ path: z.string(), value: z.string() })),
  trust: z.strictObject({
    arithmetic: z.enum(['balanced', 'mismatch', 'insufficient', 'unsupported']),
    completeness: z.enum(['complete', 'incomplete', 'unknown']),
    product_identity: z.literal('unverified'),
    requires_review: z.literal(true),
    issues: z.array(z.string()),
  }),
});

export function isSourceDecimal(value: string): boolean {
  return /^-?(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(value) && value.replace(/[-.]/g, '').length <= 38;
}

/** Never use Intl's fallback of two digits for an unknown currency code. */
export function currencyExponent(currency: string | null): number | null {
  if (!currency || !Intl.supportedValuesOf('currency').includes(currency)) return null;
  return (
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? null
  );
}

export function normalizeInvoiceDocument(
  raw: unknown,
  inputTruncated = false,
): InvoiceDocumentDraft {
  const source = invoiceSourceSchema.parse(raw);
  const unsupported: InvoiceDocumentDraft['unsupported_fields'] = [];
  const decimal = (value: string | null, path: string): string | null => {
    if (value === null) return null;
    if (isSourceDecimal(value)) return value;
    unsupported.push({ path, value });
    return null;
  };
  const adjustments = (values: typeof source.adjustments, path: string) =>
    values.map((entry, index) => ({
      ...entry,
      amount: decimal(entry.amount, `${path}.${index}.amount`),
    }));
  let date = source.invoice_date;
  if (date !== null && !z.iso.date().safeParse(date).success) {
    unsupported.push({ path: 'invoice_date', value: date });
    date = null;
  }
  const currency = source.currency === '' ? null : (source.currency?.toUpperCase() ?? null);
  const exponent = currencyExponent(currency);
  if (currency && exponent === null) unsupported.push({ path: 'currency', value: currency });
  const seen = new Set<string>();
  const lines = source.lines.map((line, index) => {
    if (seen.has(line.id)) unsupported.push({ path: `lines.${index}.id`, value: line.id });
    seen.add(line.id);
    return {
      ...line,
      quantity: decimal(line.quantity, `lines.${index}.quantity`),
      unit: line.unit === '' ? null : line.unit,
      unit_price: decimal(line.unit_price, `lines.${index}.unit_price`),
      amount: decimal(line.amount, `lines.${index}.amount`),
      adjustments: adjustments(line.adjustments, `lines.${index}.adjustments`),
    };
  });
  return {
    ...source,
    version: 'invoice-document-v2',
    authority: 'draft',
    vendor_name: normalizeVendorName(source.vendor_name),
    invoice_number: source.invoice_number === '' ? null : source.invoice_number,
    invoice_date: date,
    currency,
    currency_exponent: exponent,
    amounts: {
      subtotal: decimal(source.amounts.subtotal, 'amounts.subtotal'),
      gross: decimal(source.amounts.gross, 'amounts.gross'),
      balance_due: decimal(source.amounts.balance_due, 'amounts.balance_due'),
      paid_amount: decimal(source.amounts.paid_amount, 'amounts.paid_amount'),
    },
    adjustments: adjustments(source.adjustments, 'adjustments'),
    lines,
    completeness: { ...source.completeness, input_truncated: inputTruncated },
    unsupported_fields: unsupported,
  };
}
