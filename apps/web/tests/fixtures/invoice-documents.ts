import type { InvoiceDocumentSource } from '@/lib/invoices/invoice-document';

/** Synthetic documents only; no customer or mailbox data. */
export function completeInvoiceSource(): InvoiceDocumentSource {
  return {
    document_type: 'invoice',
    vendor_name: 'Fixture Supply',
    invoice_date: '2025-02-28',
    invoice_number: 'FIX-100',
    currency: 'USD',
    amounts: { subtotal: '100.00', gross: '100.00', balance_due: '100.00', paid_amount: '0.00' },
    adjustments: [],
    lines: [
      {
        id: '1',
        description: 'Nitrile gloves, medium',
        quantity: '10',
        unit: 'each',
        unit_price: '10.00',
        amount: '100.00',
        adjustments: [],
        product: { sku: 'GLV-M', brand: null, variant: 'medium' },
      },
    ],
    completeness: { all_lines_visible: true, page_count: 1, pages_read: 1, declared_line_count: 1 },
  };
}
