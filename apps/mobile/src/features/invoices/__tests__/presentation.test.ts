import type { MobileInvoiceSummary } from '@procuremate/shared-types';
import {
  formatInvoiceDate,
  formatInvoiceAmount,
  invoiceLifecyclePresentation,
  invoicePrimaryAction,
} from '../presentation';

const invoice: MobileInvoiceSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  vendorName: 'Sysco',
  invoiceDate: '2026-07-30',
  totalAmount: 42.5,
  kind: 'invoice',
  ocrStatus: 'complete',
  reviewStatus: 'pending',
  paid: false,
  lineCount: 2,
  createdAt: '2026-07-30T14:58:00.000Z',
};

it('keeps OCR, inventory-review, and payment states distinct', () => {
  expect(invoiceLifecyclePresentation(invoice)).toEqual({ kind: 'review', label: 'Needs review' });
  expect(invoiceLifecyclePresentation({ ...invoice, ocrStatus: 'in_progress' })).toEqual({
    kind: 'neutral',
    label: 'Reading',
  });
  expect(invoiceLifecyclePresentation({ ...invoice, reviewStatus: 'approved' })).toEqual({
    kind: 'healthy',
    label: 'Applied',
  });
  expect(invoiceLifecyclePresentation({ ...invoice, reviewStatus: 'rejected' })).toEqual({
    kind: 'neutral',
    label: 'Not applied',
  });
});

it('formats only real money and dates without fabricating fallbacks', () => {
  expect(formatInvoiceAmount(42.5)).toBe('42.50');
  expect(formatInvoiceAmount(null)).toBe('Amount not detected');
  expect(formatInvoiceDate('2026-07-30')).toContain('Jul');
  expect(formatInvoiceDate(null)).toBe('Date not detected');
});

it('explains the next real action without claiming native stock approval', () => {
  // Every action named here must exist on the handheld — the web invoice
  // pages were deleted, so copy must never send anyone there.
  expect(invoicePrimaryAction(invoice)).toBe(
    'Match each line to a product below, then apply the invoice to stock its lines.',
  );
  expect(invoicePrimaryAction({ ...invoice, reviewStatus: 'approved' })).toBe(
    'The reviewed lines have already been applied.',
  );
  expect(invoicePrimaryAction({ ...invoice, reviewStatus: 'rejected' })).toBe(
    'This invoice was closed without applying its lines.',
  );
});
