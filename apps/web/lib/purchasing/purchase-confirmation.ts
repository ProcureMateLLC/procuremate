import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  MINOR_PATTERN,
  assertQuantity,
  type Database,
  type PurchaseMatchIdentityV1,
  type PurchaseMatchCandidateV1,
} from '@procuremate/shared-types';
import { fail, fromRpcError } from '@/lib/api/respond';
import { resolveUpload } from '@/lib/uploads/server';
import { purchaseEvidenceSchema } from './purchase-evidence';

const text = z.string().trim().min(1).max(300);
const minor = z.string().regex(MINOR_PATTERN);
export const purchaseMatchIdentitySchema: z.ZodType<PurchaseMatchIdentityV1> = z.strictObject({
  supplier: text,
  reference: text.nullable(),
  businessDate: z.iso.date(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  exponent: z.number().int().min(0).max(18),
  grossMinor: minor,
});
const base = { version: z.literal('purchase-confirmation-v1'), invoiceId: z.uuid() };
const quantity = z
  .string()
  .refine((value) => {
    try {
      assertQuantity(value);
      return true;
    } catch {
      return false;
    }
  }, 'Exact known quantity required')
  .nullable();
export const purchaseConfirmationSchema = z.discriminatedUnion('action', [
  z.strictObject({
    ...base,
    action: z.literal('post'),
    identity: purchaseMatchIdentitySchema,
    purchase: purchaseEvidenceSchema,
    distinctPurchase: z.boolean(),
    links: z
      .array(
        z.strictObject({
          sourceLineId: text.max(150),
          targetEventId: z.uuid(),
          amountMinor: minor,
        }),
      )
      .max(1000),
  }),
  z.strictObject({
    ...base,
    action: z.literal('link'),
    identity: purchaseMatchIdentitySchema,
    claimId: z.uuid(),
    documentType: z.enum(['invoice', 'receipt', 'credit_note', 'payment_statement', 'other']),
    lines: z
      .array(
        z.strictObject({
          eventId: z.uuid(),
          lineId: text.max(150),
          amountMinor: minor,
          quantity,
          inventoryChangeId: z.uuid().nullable(),
          orderLineId: z.uuid().nullable(),
        }),
      )
      .min(1)
      .max(1000),
  }),
  z.strictObject({ ...base, action: z.literal('preview'), identity: purchaseMatchIdentitySchema }),
  z.strictObject({ ...base, action: z.literal('hold') }),
  z.strictObject({ ...base, action: z.literal('reject') }),
]);
export type PurchaseConfirmationCommand = z.infer<typeof purchaseConfirmationSchema>;
const postingReceipt = z.strictObject({
  version: z.literal(1),
  claimId: z.uuid(),
  evidenceId: z.uuid(),
  projectionId: z.uuid(),
  events: z.array(z.strictObject({ lineId: text, eventId: z.uuid() })).min(1),
});
const candidateSchema: z.ZodType<PurchaseMatchCandidateV1> = z.strictObject({
  claimId: z.uuid(),
  identity: purchaseMatchIdentitySchema,
  reason: z.enum(['supplier_reference', 'supplier_date_amount']),
});
const receiptSchema = z
  .strictObject({
    version: z.literal(1),
    invoiceId: z.uuid(),
    state: z.enum(['held', 'rejected', 'needs_review', 'confirmed', 'linked']),
    candidates: z.array(candidateSchema).optional(),
    purchase: postingReceipt.optional(),
    allocationIds: z.array(z.uuid()).optional(),
    claimId: z.uuid().optional(),
    evidenceId: z.uuid().optional(),
    duplicateOf: z.uuid().optional(),
  })
  .superRefine((value, ctx) => {
    if (
      (value.state === 'confirmed' && !value.purchase) ||
      (value.state === 'linked' && !value.purchase && !(value.claimId && value.evidenceId)) ||
      (value.state === 'needs_review' && !value.candidates)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Incomplete financial review receipt' });
    }
  });

/** Shared purchase-only service. Hash bytes through the existing tenant-checked
 * upload seam; the submitted document can never select a URL, tenant or authority. */
export async function confirmPurchaseInvoice(
  sb: SupabaseClient<Database>,
  organizationId: string,
  input: unknown,
) {
  const command = purchaseConfirmationSchema.parse(input);
  if (Buffer.byteLength(JSON.stringify(command), 'utf8') > 1_000_000)
    return {
      ok: false as const,
      response: fail('Purchase review is too large', 413, 'payload_too_large'),
    };
  if (command.action === 'post') {
    command.purchase.facts.sort((a, b) => (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0));
  }
  const { data: invoice, error } = await sb
    .from('invoices')
    .select('id,file_url')
    .eq('organization_id', organizationId)
    .eq('id', command.invoiceId)
    .maybeSingle();
  if (error) return { ok: false as const, response: fromRpcError(error) };
  if (!invoice)
    return { ok: false as const, response: fail('Invoice unavailable', 404, 'not_found') };
  let sourceHash: string | null = null;
  if (invoice.file_url && (command.action === 'post' || command.action === 'link')) {
    const resolved = await resolveUpload(
      new Request('https://local.invalid/purchase-file', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ upload_key: invoice.file_url }),
      }),
      { resource: 'invoice', orgId: organizationId },
    );
    if (!resolved.ok) return resolved;
    sourceHash = createHash('sha256').update(resolved.upload.bytes).digest('hex');
  }
  const payload = { command, sourceHash, expectedFilePath: invoice.file_url };
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > 1_048_576)
    return {
      ok: false as const,
      response: fail('Purchase review is too large', 413, 'payload_too_large'),
    };
  const { data, error: rpcError } = await sb.rpc('confirm_purchase_invoice_v1', {
    p_input: payload,
  });
  if (rpcError) {
    if (['22023', '22P02', '22007', '22008', '23514'].includes(rpcError.code))
      return {
        ok: false as const,
        response: fail(
          'Review the document amounts, units and linked evidence before confirming.',
          422,
          'invalid',
        ),
      };
    if (rpcError.code === '23505')
      return {
        ok: false as const,
        response: fail(
          'This document has changed or already has a purchase decision. Reload its review.',
          409,
          'conflict',
        ),
      };
    return { ok: false as const, response: fromRpcError(rpcError) };
  }
  return { ok: true as const, data: receiptSchema.parse(data) };
}
