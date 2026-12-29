import type {
  MobileInvoiceApproveLine,
  MobileInvoiceApproveResult,
} from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import {
  ingestInvoiceLinePrices,
  type InvoicePriceLine,
} from '@/lib/inventory/ingest-invoice-prices';
import { logger } from '@/lib/logger';
import type { DeliveryLine } from '@/lib/receiving/stock-delivery';
import { stockDelivery } from '@/lib/receiving/stock-delivery-load';
import { growVendorFromInvoice } from '@/lib/vendor-universe/auto-grow';

const MAX_LINES = 200;

const lineSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('existing'),
      inventory_item_id: z.string().uuid(),
      quantity: z.number().int().positive(),
      unit_price: z.number().nonnegative().nullable().optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal('new'),
      display_name: z.string().trim().min(1).max(300),
      canonical_item_id: z.string().uuid().nullable().optional(),
      quantity: z.number().int().positive(),
      unit_price: z.number().nonnegative().nullable().optional(),
    })
    .strict(),
]);

export const mobileInvoiceApproveBodySchema = z
  .object({ lines: z.array(lineSchema).min(1).max(MAX_LINES) })
  .strict();

/**
 * The shape a completed approve stored on the ledger. A replay reads jsonb back,
 * so it is parsed rather than cast: a row that is not an approve receipt (a key
 * reused across commands, a hand-edited row) must read as a conflict the person
 * can act on, not as a silently wrong "0 lines stocked".
 */
const storedReceiptSchema = z
  .object({
    approved: z.boolean(),
    linesStocked: z.number().int().nonnegative(),
    unmatched: z.array(z.string()),
  })
  .strict();

export type InvoiceApproveErrorKind = 'conflict' | 'not_found' | 'not_pending' | 'rpc';

export class MobileInvoiceApproveError extends Error {
  readonly kind: InvoiceApproveErrorKind;

  constructor(kind: InvoiceApproveErrorKind, message: string) {
    super(message);
    this.name = 'MobileInvoiceApproveError';
    this.kind = kind;
  }
}

type InvoiceClient = SupabaseClient<Database>;

/**
 * Approve a recorded invoice from the handheld, stocking its lines through the
 * one stocking engine (`stockDelivery`, the same path invoice-approve on the
 * web and the check-in seams use), at most once.
 *
 * The person mapped each line on the phone: an `existing` line names the
 * product they picked, a `new` line carries the canonical the strict matcher
 * resolved (or none, in which case the engine matches by name again). The
 * engine is a sequence of writes, not a transaction, so the request id is
 * claimed on the ledger before the first write; a replay returns the stored
 * receipt. An `unmatched` outcome stocks nothing and is still a COMPLETED
 * receipt — the corrected attempt is a new logical approve with a new key.
 *
 * The invoice is read and checked BEFORE the claim: an invoice that is no
 * longer pending must not spend a request id the phone would have to replace.
 */
export async function approveInvoiceFromHandheld(
  client: InvoiceClient,
  input: Readonly<{
    organizationId: string;
    vertical: string;
    invoiceId: string;
    lines: readonly MobileInvoiceApproveLine[];
    requestId: string;
    userId: string;
  }>,
): Promise<MobileInvoiceApproveResult> {
  const { data: invoice, error: invoiceError } = await client
    .from('invoices')
    .select('id, review_status, vendor_name, invoice_date')
    .eq('organization_id', input.organizationId)
    .eq('id', input.invoiceId)
    .maybeSingle();
  if (invoiceError) throw new MobileInvoiceApproveError('rpc', invoiceError.message);
  if (!invoice) throw new MobileInvoiceApproveError('not_found', 'invoice not found');
  if (invoice.review_status !== 'pending') {
    throw new MobileInvoiceApproveError('not_pending', `invoice is ${invoice.review_status}`);
  }

  const { data: claim, error: claimError } = await client.rpc('mobile_write_claim', {
    p_command: 'invoice_approval',
    p_request_id: input.requestId,
  });
  if (claimError) throw new MobileInvoiceApproveError('rpc', claimError.message);

  if (claim === null) {
    const { data: receipt, error: receiptError } = await client.rpc('mobile_write_receipt', {
      p_command: 'invoice_approval',
      p_request_id: input.requestId,
    });
    if (receiptError) throw new MobileInvoiceApproveError('conflict', receiptError.message);
    const stored = storedReceiptSchema.safeParse(receipt);
    if (!stored.success) {
      throw new MobileInvoiceApproveError('conflict', 'stored receipt is not an approve receipt');
    }
    return stored.data;
  }

  const lines: DeliveryLine[] = input.lines.map((line) =>
    line.mode === 'existing'
      ? {
          mode: 'existing',
          inventory_item_id: line.inventory_item_id,
          quantity: line.quantity,
          unit_price: line.unit_price ?? null,
        }
      : {
          mode: 'new',
          canonical_item_id: line.canonical_item_id ?? null,
          display_name: line.display_name,
          zone_id: null,
          quantity: line.quantity,
          unit_price: line.unit_price ?? null,
        },
  );

  const result = await stockDelivery(client, {
    organizationId: input.organizationId,
    vertical: input.vertical,
    lines,
    proof: { kind: 'invoice', ref_id: input.invoiceId },
    invoiceId: input.invoiceId,
  });

  let receipt: MobileInvoiceApproveResult;
  if (result.unmatched.length > 0) {
    // The engine's all-or-nothing rule: nothing stocked, invoice stays pending.
    receipt = { approved: false, linesStocked: 0, unmatched: result.unmatched };
  } else {
    const { error } = await client
      .from('invoices')
      .update({ review_status: 'approved' })
      .eq('id', input.invoiceId)
      .eq('organization_id', input.organizationId);
    if (error) {
      // The stock is in. Report filed-not-approved rather than failing, which
      // would invite a retry that stocks it again (the claim stays completed).
      logger.warn('mobile invoice approve: status update failed', {
        invoiceId: input.invoiceId,
        error: error.message,
      });
      receipt = { approved: false, linesStocked: result.linesApplied, unmatched: [] };
    } else {
      receipt = { approved: true, linesStocked: result.linesApplied, unmatched: [] };
      await growVendorAndIngestPrices(client, input, invoice, result.pricedLines);
    }
  }

  const { error: completeError } = await client.rpc('mobile_write_complete', {
    p_claim: claim,
    p_receipt: receipt,
  });
  // Same choice as createItemsInRoom: the writes landed, so an unrecorded
  // receipt is logged, not thrown — a later replay of this key conflicts
  // instead of replaying, and the route's copy sends the person to check.
  if (completeError) {
    logger.warn('mobile invoice approve receipt not recorded', { error: completeError.message });
  }
  return receipt;
}

/**
 * The same auto-grow + price ingest the web approve route runs, so a handheld
 * approval feeds the vendor universe and the `vendor_prices` cache identically —
 * the phone is the only invoice client, so skipping it here would mean the
 * signal is never collected at all.
 *
 * Best-effort by construction: the stock and the status flip are already
 * durable, so a failure here is logged and the receipt is returned unchanged.
 */
async function growVendorAndIngestPrices(
  client: InvoiceClient,
  input: Readonly<{ organizationId: string; invoiceId: string; userId: string }>,
  invoice: Readonly<{ vendor_name: string | null; invoice_date: string | null }>,
  pricedLines: readonly InvoicePriceLine[],
): Promise<void> {
  if (invoice.vendor_name === null || invoice.vendor_name.trim() === '') return;
  try {
    const grow = await growVendorFromInvoice(
      client,
      input.organizationId,
      input.userId,
      invoice.vendor_name,
    );
    if (grow.vendor?.id === undefined) return;
    await ingestInvoiceLinePrices(client, {
      organizationId: input.organizationId,
      vendorId: grow.vendor.id,
      quotedAt: invoice.invoice_date ?? new Date().toISOString(),
      lines: [...pricedLines],
    });
  } catch (error) {
    logger.warn('mobile invoice approve auto-grow / price ingest failed', {
      invoiceId: input.invoiceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
