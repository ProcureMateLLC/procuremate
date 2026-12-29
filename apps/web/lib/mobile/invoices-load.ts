import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  MobileInvoiceKind,
  MobileInvoiceOcrStatus,
  MobileInvoiceReviewStatus,
  Vertical,
} from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import { loadCanonicalCatalog } from '@/lib/inventory/canonical-catalog-load';
import { buildMobileInvoiceDetail, buildMobileInvoices, type MobileInvoiceRow } from './invoices';

export const MOBILE_INVOICE_LIMIT = 100;

interface InvoiceDatabaseRow {
  id: string;
  vendor_name: string | null;
  invoice_date: string | null;
  total_amount: number | null;
  kind: MobileInvoiceKind;
  ocr_status: MobileInvoiceOcrStatus;
  review_status: MobileInvoiceReviewStatus;
  paid_at: string | null;
  parsed_lines: unknown;
  extracted_at: string | null;
  created_at: string;
}

const INVOICE_SELECT =
  'id, vendor_name, invoice_date, total_amount, kind, ocr_status, review_status, paid_at, parsed_lines, extracted_at, created_at';

export async function loadMobileInvoices(
  sb: SupabaseClient<Database>,
  organizationId: string,
  organizationName: string,
) {
  const { data, error } = await sb
    .from('invoices')
    .select(INVOICE_SELECT)
    .eq('organization_id', organizationId)
    .order('created_at', { ascending: false })
    .limit(MOBILE_INVOICE_LIMIT + 1);
  if (error) throw new Error(error.message);
  return buildMobileInvoices((data ?? []).map(invoiceRow), organizationName, MOBILE_INVOICE_LIMIT);
}

export async function loadMobileInvoiceDetail(
  sb: SupabaseClient<Database>,
  organizationId: string,
  organizationName: string,
  vertical: Vertical,
  invoiceId: string,
) {
  const { data, error } = await sb
    .from('invoices')
    .select(INVOICE_SELECT)
    .eq('organization_id', organizationId)
    .eq('id', invoiceId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;

  const canonicals = await loadCanonicalCatalog(sb, vertical);
  return buildMobileInvoiceDetail(invoiceRow(data), organizationName, canonicals);
}

function invoiceRow(row: InvoiceDatabaseRow): MobileInvoiceRow {
  return {
    id: row.id,
    vendorName: row.vendor_name,
    invoiceDate: row.invoice_date,
    totalAmount: row.total_amount,
    kind: row.kind,
    ocrStatus: row.ocr_status,
    reviewStatus: row.review_status,
    paidAt: row.paid_at,
    parsedLines: row.parsed_lines,
    extractedAt: row.extracted_at,
    createdAt: row.created_at,
  };
}
