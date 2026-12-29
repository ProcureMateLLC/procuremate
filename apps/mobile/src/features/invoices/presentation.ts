import type { MobileInvoiceSummary } from '@procuremate/shared-types';
import type { StatusKind } from '../../theme/tokens';

export function invoiceLifecyclePresentation(invoice: MobileInvoiceSummary): {
  kind: StatusKind;
  label: string;
} {
  if (invoice.ocrStatus === 'pending' || invoice.ocrStatus === 'in_progress') {
    return { kind: 'neutral', label: 'Reading' };
  }
  if (invoice.reviewStatus === 'approved') return { kind: 'healthy', label: 'Applied' };
  if (invoice.reviewStatus === 'rejected') return { kind: 'neutral', label: 'Not applied' };
  return { kind: 'review', label: 'Needs review' };
}

export function invoicePrimaryAction(invoice: MobileInvoiceSummary): string {
  // Every action named here must exist on the handheld — the web invoice
  // pages were deleted, so copy must never send anyone there.
  if (invoice.ocrStatus === 'pending' || invoice.ocrStatus === 'in_progress') {
    return 'ProcureMate is still reading this invoice.';
  }
  if (invoice.reviewStatus === 'approved') return 'The reviewed lines have already been applied.';
  if (invoice.reviewStatus === 'rejected') {
    return 'This invoice was closed without applying its lines.';
  }
  return 'Match each line to a product below, then apply the invoice to stock its lines.';
}

export function formatInvoiceAmount(value: number | null): string {
  return value === null
    ? 'Amount not detected'
    : new Intl.NumberFormat('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(value);
}

export function formatInvoiceDate(value: string | null): string {
  if (value === null) return 'Date not detected';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${value}T12:00:00.000Z`));
}
