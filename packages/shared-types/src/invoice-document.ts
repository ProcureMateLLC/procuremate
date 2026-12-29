export interface InvoiceAdjustment {
  kind: 'discount' | 'tax' | 'shipping' | 'fee';
  /** Signed source decimal; unknown is null. Never a floating-point amount. */
  amount: string | null;
}

export interface InvoiceDocumentLine {
  id: string;
  description: string;
  quantity: string | null;
  unit: string | null;
  unit_price: string | null;
  amount: string | null;
  adjustments: InvoiceAdjustment[];
  product: { sku: string | null; brand: string | null; variant: string | null };
}

export interface InvoiceDocumentDraft {
  version: 'invoice-document-v2';
  authority: 'draft';
  document_type: 'invoice' | 'receipt' | 'credit_note' | 'statement' | 'unknown';
  vendor_name: string | null;
  invoice_date: string | null;
  invoice_number: string | null;
  currency: string | null;
  currency_exponent: number | null;
  amounts: {
    subtotal: string | null;
    gross: string | null;
    balance_due: string | null;
    paid_amount: string | null;
  };
  adjustments: InvoiceAdjustment[];
  lines: InvoiceDocumentLine[];
  completeness: {
    all_lines_visible: boolean | null;
    page_count: number | null;
    pages_read: number | null;
    declared_line_count: number | null;
    input_truncated: boolean;
  };
  unsupported_fields: { path: string; value: string }[];
}

export interface InvoiceDocumentTrust {
  arithmetic: 'balanced' | 'mismatch' | 'insufficient' | 'unsupported';
  completeness: 'complete' | 'incomplete' | 'unknown';
  product_identity: 'unverified';
  requires_review: true;
  issues: string[];
}

export interface InvoiceDocumentV2 extends InvoiceDocumentDraft {
  trust: InvoiceDocumentTrust;
}
