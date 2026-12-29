import { completeInvoiceSource } from '@/tests/fixtures/invoice-documents';
import { normalizeInvoiceDocument } from '@/lib/invoices/invoice-document';
import { reconcileInvoice } from '@/lib/claude/invoice-reconcile';
import type { ReviewMapping } from '@/lib/invoices/purchase-review';
export function reviewFixture() {
  const source = completeInvoiceSource();
  source.lines = Array.from({ length: 12 }, (_, index) => ({
    ...source.lines[0]!,
    id: String(index + 1),
    quantity: '1',
    unit_price: '10.00',
    amount: '10.00',
    product: { sku: `SKU-${index}`, brand: null, variant: 'medium' },
  }));
  source.amounts = { subtotal: '120.00', gross: '120.00', balance_due: null, paid_amount: null };
  source.completeness.declared_line_count = 12;
  const normalized = normalizeInvoiceDocument(source);
  const document = { ...normalized, trust: reconcileInvoice(normalized) };
  const mappings: ReviewMapping[] = source.lines.slice(0, 11).map((line, index) => ({
    lineId: line.id,
    evidenceId: '00000000-0000-4000-8000-000000000001',
    supplier: source.vendor_name!,
    sku: line.product.sku!,
    variant: 'medium',
    listingUnit: 'each',
    numerator: '1',
    denominator: '1',
    product: {
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      canonicalItemId: '00000000-0000-4000-8000-000000000002',
      name: `Gloves ${index}`,
      unit: 'each',
      category: 'meds',
      room: 'Receiving',
    },
  }));
  return { document, mappings, products: mappings.map((entry) => entry.product) };
}
