import type {
  MobileInvoiceDetail,
  MobileInvoiceDetailLine,
  MobileInvoiceKind,
  MobileInvoiceLine,
  MobileInvoiceOcrStatus,
  MobileInvoiceReviewStatus,
  MobileInvoicesPage,
  MobileInvoiceSummary,
} from '@procuremate/shared-types';
import { displayVendorName } from '@/lib/invoices/vendor';
import { matchCanonical, type CanonicalItem } from '@/lib/inventory/match-canonical';

export interface MobileInvoiceRow {
  id: string;
  vendorName: string | null;
  invoiceDate: string | null;
  totalAmount: number | null;
  kind: MobileInvoiceKind;
  ocrStatus: MobileInvoiceOcrStatus;
  reviewStatus: MobileInvoiceReviewStatus;
  paidAt: string | null;
  parsedLines: unknown;
  extractedAt: string | null;
  createdAt: string;
}

export function buildMobileInvoices(
  rows: readonly MobileInvoiceRow[],
  organizationName: string,
  limit: number,
): MobileInvoicesPage {
  if (!Number.isInteger(limit) || limit < 1) throw new Error('Invoice limit must be positive');
  return {
    items: rows.slice(0, limit).map((row) => invoiceSummary(row, organizationName)),
    truncated: rows.length > limit,
  };
}

export function buildMobileInvoiceDetail(
  row: MobileInvoiceRow,
  organizationName: string,
  canonicals: readonly CanonicalItem[],
): MobileInvoiceDetail {
  const parsed = parseInvoiceLines(row.parsedLines);
  // The same strict matcher stockDelivery applies at approve time, so the
  // screen never promises a match the engine will refuse.
  const canonicalList = [...canonicals];
  const lines: MobileInvoiceDetailLine[] = parsed.lines.map((line) => {
    const match = matchCanonical(line.description, canonicalList);
    return { ...line, matched: match !== null, canonicalItemId: match?.id ?? null };
  });
  return {
    invoice: invoiceSummary(row, organizationName, lines.length),
    lines,
    omittedLineCount: parsed.omitted,
    extractedAt: nullableText(row.extractedAt),
  };
}

function invoiceSummary(
  row: MobileInvoiceRow,
  organizationName: string,
  knownLineCount?: number,
): MobileInvoiceSummary {
  const lines = knownLineCount ?? parseInvoiceLines(row.parsedLines).lines.length;
  return {
    id: row.id,
    vendorName: displayVendorName(row.vendorName, organizationName),
    invoiceDate: validInvoiceDate(row.invoiceDate),
    totalAmount: nullableMoney(row.totalAmount),
    kind: row.kind,
    ocrStatus: row.ocrStatus,
    reviewStatus: row.reviewStatus,
    paid: row.paidAt !== null,
    lineCount: lines,
    createdAt: row.createdAt,
  };
}

function parseInvoiceLines(value: unknown): {
  lines: MobileInvoiceLine[];
  omitted: number;
} {
  if (value === null || value === undefined) return { lines: [], omitted: 0 };
  if (!Array.isArray(value)) return { lines: [], omitted: 1 };

  const lines: MobileInvoiceLine[] = [];
  let omitted = 0;
  for (const candidate of value) {
    const line = parseInvoiceLine(candidate);
    if (line === null) omitted += 1;
    else lines.push(line);
  }
  return { lines, omitted };
}

function parseInvoiceLine(value: unknown): MobileInvoiceLine | null {
  if (!isRecord(value)) return null;
  const description = typeof value.description === 'string' ? value.description.trim() : '';
  const quantity = value.quantity;
  if (!description || !isPositiveFinite(quantity)) return null;

  const unitPrice = 'unit_price' in value ? value.unit_price : value.unitPrice;
  const amount = value.amount;
  if (!isNullableMoney(unitPrice) || !isNullableMoney(amount)) return null;
  return {
    description,
    quantity,
    unitPrice: unitPrice ?? null,
    amount: amount ?? null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNullableMoney(value: unknown): value is number | null | undefined {
  return value === null || value === undefined || nullableMoney(value) !== null;
}

function nullableMoney(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function nullableText(value: string | null): string | null {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.length === 0) return null;
  return trimmed;
}

function validInvoiceDate(value: string | null): string | null {
  const date = nullableText(value);
  if (date === null || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date ? null : date;
}
