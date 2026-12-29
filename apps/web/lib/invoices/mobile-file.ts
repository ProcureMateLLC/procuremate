import type { MobileInvoiceFileResult } from '@procuremate/shared-types';
import type { Database, TablesInsert } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { logger } from '@/lib/logger';
import type { DeliveryLine } from '@/lib/receiving/stock-delivery';
import { stockDelivery } from '@/lib/receiving/stock-delivery-load';
import { UNKNOWN_VENDOR_LABEL, normalizeVendorName } from '@/lib/invoices/vendor';

const MAX_LINES = 200;

// The same shape `MobileInvoiceLine` already uses for reading an invoice back,
// so a line means one thing whichever direction it travels.
const invoiceLineSchema = z
  .object({
    description: z.string().trim().min(1).max(300),
    quantity: z.number().finite().nonnegative(),
    unitPrice: z.number().nonnegative().nullable(),
    amount: z.number().nullable(),
  })
  .strict();

export const mobileInvoiceFileBodySchema = z
  .object({
    vendor_name: z.string().trim().max(200).nullable(),
    invoice_date: z.string().trim().min(1).max(40).nullable(),
    total_amount: z.number().nullable(),
    file_path: z.string().trim().min(1).max(1024),
    lines: z.array(invoiceLineSchema).max(MAX_LINES),
  })
  .strict();

export type MobileInvoiceFileBody = z.infer<typeof mobileInvoiceFileBodySchema>;

export type InvoiceFileErrorKind = 'conflict' | 'rpc';

export class MobileInvoiceFileError extends Error {
  readonly kind: InvoiceFileErrorKind;

  constructor(kind: InvoiceFileErrorKind, message: string) {
    super(message);
    this.name = 'MobileInvoiceFileError';
    this.kind = kind;
  }
}

type InvoiceClient = SupabaseClient<Database>;

/**
 * File an invoice a person photographed, and stock it when every line matches.
 *
 * The web flow is three steps — extract, create, then approve after a human maps
 * each line to a product. A phone is the wrong place to build a line-mapping
 * table, so this collapses the steps a handheld CAN do and is explicit about the
 * one it cannot: lines are offered to `stockDelivery` as `new`, which auto-matches
 * them against the org's canonical dictionary by name.
 *
 * Approval is all-or-nothing on matching, and that rule belongs to the shared
 * engine, not to this caller: if any line fails to match, NOTHING is stocked. The
 * invoice is still recorded and `unmatched` names the lines that need a person —
 * the screen points them at the native fix (add the products from Track, then
 * read the invoice again). That is the difference between an unfinished job and
 * a lost one. There is no web hand-off: the web invoice pages were deleted.
 *
 * The request id is claimed before the insert, so a retry cannot file the same
 * photographed invoice twice.
 */
export async function fileInvoice(
  client: InvoiceClient,
  input: Readonly<{
    organizationId: string;
    organizationName: string;
    userId: string;
    vertical: string;
    body: MobileInvoiceFileBody;
    requestId: string;
  }>,
): Promise<MobileInvoiceFileResult> {
  const { data: claim, error: claimError } = await client.rpc('mobile_write_claim', {
    p_command: 'invoice_approval',
    p_request_id: input.requestId,
  });
  if (claimError) throw new MobileInvoiceFileError('rpc', claimError.message);

  if (claim === null) {
    const { data: receipt, error: receiptError } = await client.rpc('mobile_write_receipt', {
      p_command: 'invoice_approval',
      p_request_id: input.requestId,
    });
    if (receiptError) throw new MobileInvoiceFileError('conflict', receiptError.message);
    return receipt as unknown as MobileInvoiceFileResult;
  }

  // Same vendor hygiene as the web create: never store a placeholder, our own
  // company, or the org itself as a vendor.
  const vendorName =
    normalizeVendorName(input.body.vendor_name ?? '', input.organizationName) ??
    UNKNOWN_VENDOR_LABEL;

  const insertPayload: TablesInsert<'invoices'> = {
    organization_id: input.organizationId,
    vendor_name: vendorName,
    // The column is not nullable and an extractor that could not read a date is
    // a normal outcome. Filing it under today is honest — it is when we
    // recorded it.
    invoice_date: input.body.invoice_date ?? new Date().toISOString().slice(0, 10),
    total_amount: input.body.total_amount,
    parsed_lines: input.body.lines,
    file_url: input.body.file_path,
    ocr_status: 'complete',
    extracted_at: new Date().toISOString(),
    uploaded_by: input.userId,
  };

  const { data: row, error: insertError } = await client
    .from('invoices')
    .insert(insertPayload)
    .select('id')
    .single();
  if (insertError || !row) {
    throw new MobileInvoiceFileError(
      'rpc',
      insertError?.message ?? 'invoice insert returned no row',
    );
  }

  const result = await approveIfEveryLineMatches(client, {
    invoiceId: row.id,
    organizationId: input.organizationId,
    vertical: input.vertical,
    lines: input.body.lines,
  });

  const receipt: MobileInvoiceFileResult = { invoiceId: row.id, ...result };
  const { error: completeError } = await client.rpc('mobile_write_complete', {
    p_claim: claim,
    p_receipt: receipt,
  });
  if (completeError) throw new MobileInvoiceFileError('rpc', completeError.message);

  return receipt;
}

async function approveIfEveryLineMatches(
  client: InvoiceClient,
  input: Readonly<{
    invoiceId: string;
    organizationId: string;
    vertical: string;
    lines: MobileInvoiceFileBody['lines'];
  }>,
): Promise<Omit<MobileInvoiceFileResult, 'invoiceId'>> {
  // A line with no usable quantity cannot be stocked, and rounding one up would
  // invent inventory. Those lines are reported as unmatched so a person decides.
  const stockable: DeliveryLine[] = [];
  const unstockable: string[] = [];
  for (const line of input.lines) {
    const quantity = Math.trunc(line.quantity);
    if (quantity <= 0 || quantity !== line.quantity) {
      unstockable.push(line.description);
      continue;
    }
    stockable.push({
      mode: 'new',
      canonical_item_id: null,
      display_name: line.description,
      zone_id: null,
      quantity,
      unit_price: line.unitPrice,
    });
  }

  if (stockable.length === 0) {
    return { approved: false, linesStocked: 0, unmatched: unstockable };
  }

  const result = await stockDelivery(client, {
    organizationId: input.organizationId,
    vertical: input.vertical,
    lines: stockable,
    proof: { kind: 'invoice', ref_id: input.invoiceId },
    invoiceId: input.invoiceId,
  });

  const unmatched = [...unstockable, ...result.unmatched];
  if (unmatched.length > 0) {
    // Matching the web approve route exactly: any unmatched line means nothing
    // was stocked and the invoice stays unapproved for a person to finish.
    return { approved: false, linesStocked: 0, unmatched };
  }

  const { error } = await client
    .from('invoices')
    .update({ review_status: 'approved' })
    .eq('id', input.invoiceId)
    .eq('organization_id', input.organizationId);
  if (error) {
    // The stock is already in and the invoice is recorded. Report it as filed
    // but not approved rather than failing the whole call and inviting a retry
    // that would stock it again.
    logger.warn('mobile invoice approve: status update failed', {
      invoiceId: input.invoiceId,
      error: error.message,
    });
    return { approved: false, linesStocked: result.linesApplied, unmatched: [] };
  }

  return { approved: true, linesStocked: result.linesApplied, unmatched: [] };
}
