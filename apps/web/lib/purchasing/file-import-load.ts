import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import {
  importMappingSchema,
  IMPORT_MAX_BYTES,
  IMPORT_FIELDS,
  previewPurchaseFile,
} from './file-import';
import { purchaseMatchIdentitySchema } from './purchase-confirmation';

export const importReviewSchema = z.strictObject({
  recordId: z.string().min(1).max(150),
  distinctPurchase: z.boolean(),
  linkClaimId: z.uuid().nullable(),
  originalEventId: z.uuid().nullable(),
  paymentTargetId: z.uuid().nullable(),
});
const requestSchema = z.strictObject({
  fileId: z.string().min(1).max(300),
  expectedHash: z.string().regex(/^[a-f0-9]{64}$/),
  mapping: importMappingSchema,
  reviewed: z.literal(true),
  decisions: z.array(importReviewSchema).max(500),
});
export const importReceiptSchema = z
  .strictObject({
    version: z.literal(1),
    invoiceId: z.uuid(),
    state: z.enum(['confirmed', 'linked', 'needs_review']),
    candidates: z
      .array(
        z.strictObject({
          claimId: z.uuid(),
          identity: purchaseMatchIdentitySchema,
          reason: z.enum(['supplier_reference', 'supplier_date_amount']),
        }),
      )
      .optional(),
    purchase: z
      .strictObject({
        version: z.literal(1),
        claimId: z.uuid(),
        evidenceId: z.uuid(),
        projectionId: z.uuid(),
        events: z.array(z.strictObject({ lineId: z.string(), eventId: z.uuid() })).min(1),
      })
      .optional(),
    allocationIds: z.array(z.uuid()).optional(),
    claimId: z.uuid().optional(),
    evidenceId: z.uuid().optional(),
  })
  .superRefine((v, ctx) => {
    if (
      (v.state === 'confirmed' && !v.purchase) ||
      (v.state === 'linked' && !(v.claimId && v.evidenceId)) ||
      (v.state === 'needs_review' && !v.candidates)
    )
      ctx.addIssue({ code: 'custom', message: 'Incomplete financial receipt' });
  });
export type ManualImportReceipt = z.infer<typeof importReceiptSchema>;
export interface ManualImportScope {
  organizationId: string;
  userId: string;
}
export interface RetainedPurchaseFile {
  organizationId: string;
  userId: string;
  fileId: string;
  bytes: Uint8Array;
  format: 'csv' | 'json';
  namespace: string;
  ownAnalytics: boolean;
  ownPersonalization: boolean;
  mapping: z.infer<typeof importMappingSchema>;
}
/** Protected source reads. SQL independently checks the retained file and commits
 * the financial effect and processing receipt atomically at confirmation. */
export interface ManualImportSource {
  readAuthorized(scope: ManualImportScope, fileId: string): Promise<RetainedPurchaseFile>;
  assertActive(scope: ManualImportScope, file: RetainedPurchaseFile): Promise<void>;
}

/** Financial consumer only. A lost acknowledgment retries the C02 transaction;
 * the source processor retains the file/lease/checkpoint and never lives here.
 * Not activated: the SQL primitive denies all application roles until a real
 * P14 posting boundary enforces retained-file rights at the database boundary.
 * Tests use an explicit RPC double or a transaction-local test-only grant. */
export async function importPurchaseFile(
  sb: Pick<SupabaseClient<Database>, 'rpc'>,
  scope: ManualImportScope,
  source: ManualImportSource,
  input: unknown,
) {
  const request = requestSchema.parse(input);
  const file = await source.readAuthorized(scope, request.fileId);
  if (
    file.organizationId !== scope.organizationId ||
    file.userId !== scope.userId ||
    file.fileId !== request.fileId ||
    file.ownAnalytics !== true ||
    typeof file.ownPersonalization !== 'boolean' ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(file.namespace)
  )
    throw new Error('Retained file authorization does not match this review');
  if (
    file.bytes.byteLength > IMPORT_MAX_BYTES ||
    createHash('sha256').update(file.bytes).digest('hex') !== request.expectedHash
  )
    throw new Error('Retained file changed; review it again');
  if (IMPORT_FIELDS.some((field) => file.mapping[field] !== request.mapping[field]))
    throw new Error('Retained mapping changed; review it again');
  const preview = previewPurchaseFile({
    format: file.format,
    content: new TextDecoder('utf-8', { fatal: true }).decode(file.bytes),
    mapping: request.mapping,
  });
  if (!preview.ready) throw new Error('Resolve file errors before posting');
  const decisions = new Map(request.decisions.map((decision) => [decision.recordId, decision]));
  if (
    decisions.size !== request.decisions.length ||
    request.decisions.some((d) => !preview.records.some((r) => r.id === d.recordId))
  )
    throw new Error('Review decisions must identify distinct financial records');
  const receipts: { recordId: string; receipt: ManualImportReceipt }[] = [];
  for (const record of preview.records) {
    await source.assertActive(scope, file);
    const decision = decisions.get(record.id);
    const review = {
      distinctPurchase: decision?.distinctPurchase ?? false,
      linkClaimId: decision?.linkClaimId ?? null,
      originalEventId: decision?.originalEventId ?? null,
      paymentTargetId: decision?.paymentTargetId ?? null,
    };
    // An explicit source reference may resolve to an earlier successful record.
    // Missing/forward references stay unresolved, never inferred from amount/date.
    if (record.relatedRecordId) {
      const related = receipts.find((r) => r.recordId === record.relatedRecordId)?.receipt.purchase
        ?.events;
      const event = related?.length === 1 ? related[0]!.eventId : null;
      if (record.kind === 'credit' || record.kind === 'refund') review.originalEventId ??= event;
      else if (record.kind === 'payment') review.paymentTargetId ??= event;
      if (!event && !review.originalEventId && !review.paymentTargetId)
        return {
          state: 'needs_review' as const,
          receipts,
          pendingRecordId: record.id,
          reason: 'Resolve the referenced financial record',
          coverage: preview.coverage,
        };
    }
    if ((record.kind === 'credit' || record.kind === 'refund') && !review.originalEventId)
      return {
        state: 'needs_review' as const,
        receipts,
        pendingRecordId: record.id,
        reason: 'Choose the original purchase or payment',
        coverage: preview.coverage,
      };
    const { data, error } = await sb.rpc('confirm_purchase_file_record_v1', {
      p_file: file.fileId,
      p_hash: request.expectedHash,
      p_record_id: record.id,
      p_review: review,
    });
    if (error)
      throw new Error(
        'Financial import failed; replay the retained file after resolving the review',
      );
    const receipt = importReceiptSchema.parse(data);
    receipts.push({ recordId: record.id, receipt });
    if (receipt.state === 'needs_review')
      return {
        state: 'needs_review' as const,
        receipts,
        pendingRecordId: record.id,
        reason: 'Link the matching purchase or confirm a separate purchase',
        coverage: preview.coverage,
      };
  }
  return { state: 'complete' as const, receipts, coverage: preview.coverage };
}
