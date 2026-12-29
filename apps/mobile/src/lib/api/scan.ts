import type {
  MobileBarcodeMatch,
  MobileScanAnalysis,
  MobileScanCommitLine,
  MobileScanCommitReceipt,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';

const scanSuggestionSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    score: z.number().finite(),
    via: z.enum(['code', 'name']),
  })
  .strict()
  .nullable();

const mobileScanItemSchema = z
  .object({
    name: z.string().min(1),
    // Null is a real answer — the model could not establish a trustworthy count.
    // Never coerce it to 0 or 1; review has to ask the person holding the phone.
    quantity: z.number().int().nonnegative().nullable(),
    unit: z.string().min(1),
    brand: z.string().min(1).nullable(),
    codes: z.array(z.string().min(1)),
    countConfidence: z.enum(['high', 'low']),
    suggestion: scanSuggestionSchema,
  })
  .strict();

const mobileScanAnalysisSchema: z.ZodType<MobileScanAnalysis> = z
  .object({
    // Old server idempotency replies may still name the retired provider.
    engine: z.enum(['roboflow', 'claude']),
    items: z.array(mobileScanItemSchema),
  })
  .strict();

const mobileBarcodeMatchSchema: z.ZodType<MobileBarcodeMatch> = z
  .object({
    code: z.string().min(1),
    match: scanSuggestionSchema,
  })
  .strict();

/**
 * Reads an already-uploaded shelf photo. `idempotencyKey` is the capture's
 * durable replay id, so a queued retry returns the first reading instead of
 * paying for inference again.
 */
export function analyzeScanUpload(
  input: Readonly<{
    idempotencyKey: string;
    uploadKey: string;
    roomId?: string | undefined;
  }>,
  {
    client = defaultScanClient,
    signal,
  }: Readonly<{
    client?: Pick<ApiClient, 'request'>;
    signal?: AbortSignal;
  }> = {},
): Promise<MobileScanAnalysis> {
  // The room is named in the query string because the body is the upload
  // reference the shared upload seam consumes. Naming it makes each suggestion
  // resolve to the row on the photographed shelf rather than the same product in
  // some other room.
  const suffix = input.roomId === undefined ? '' : `?room_id=${encodeURIComponent(input.roomId)}`;
  return client.request(`/api/mobile/scan/analyze${suffix}`, mobileScanAnalysisSchema, {
    body: { upload_key: input.uploadKey },
    idempotencyKey: input.idempotencyKey,
    method: 'POST',
    signal,
    // Vision inference is slow on a handheld connection; the server ceiling is 300s.
    timeoutMs: 300_000,
  });
}

const scanCommitReceiptSchema: z.ZodType<MobileScanCommitReceipt> = z
  .object({
    commit_id: z.string().uuid().nullable(),
    room_id: z.string().uuid(),
    line_count: z.number().int().nonnegative(),
    applied: z.array(
      z
        .object({
          inventory_item_id: z.string().uuid(),
          change_id: z.string().uuid(),
          previous_quantity: z.number().int(),
          counted_quantity: z.number().int().nonnegative(),
        })
        .strict(),
    ),
    replayed: z.boolean(),
  })
  .strict();

/**
 * Writes a shelf count the person confirmed line by line.
 *
 * `idempotencyKey` is the capture's durable replay id, spent inside the same
 * transaction as the writes — a retried save returns the original receipt rather
 * than counting the shelf twice.
 */
export function commitScanCount(
  input: Readonly<{
    idempotencyKey: string;
    roomId: string;
    lines: readonly MobileScanCommitLine[];
  }>,
  {
    client = defaultScanClient,
    signal,
  }: Readonly<{
    client?: Pick<ApiClient, 'request'>;
    signal?: AbortSignal;
  }> = {},
): Promise<MobileScanCommitReceipt> {
  return client.request('/api/mobile/scan/commit', scanCommitReceiptSchema, {
    body: { room_id: input.roomId, lines: input.lines },
    idempotencyKey: input.idempotencyKey,
    method: 'POST',
    signal,
  });
}

/** Resolves one scanned barcode against the signed-in organization's catalog. */
export function lookupBarcode(
  code: string,
  {
    client = defaultScanClient,
    signal,
  }: Readonly<{
    client?: Pick<ApiClient, 'request'>;
    signal?: AbortSignal;
  }> = {},
): Promise<MobileBarcodeMatch> {
  return client.request('/api/mobile/scan/barcode', mobileBarcodeMatchSchema, {
    body: { code },
    method: 'POST',
    signal,
  });
}

const defaultScanClient: Pick<ApiClient, 'request'> = {
  request: (path, schema, options) => apiRequest(path, schema, options),
};
