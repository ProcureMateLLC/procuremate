import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import {
  importMappingSchema,
  importPreviewSchema,
  previewPurchaseFile,
} from '@/lib/purchasing/file-import';
import {
  importPurchaseFile,
  type ManualImportScope,
  type ManualImportSource,
  type RetainedPurchaseFile,
} from '@/lib/purchasing/file-import-load';
import { acquireSourceLease, releaseSourceLease, SourceProcessingError } from './processing';

type Client = Pick<SupabaseClient<Database>, 'rpc'>;
export const retainPurchaseFileSchema = importPreviewSchema
  .extend({
    namespace: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    sourceRights: z.literal(true),
    ownPersonalization: z.boolean(),
    cohortAuthorizationId: z.uuid().optional(),
  })
  .strict();
const retainedPayloadSchema = z.strictObject({
  content: z.string(),
  format: z.enum(['csv', 'json']),
  mapping: importMappingSchema,
  namespace: z.string(),
  uploadedBy: z.uuid(),
  fileHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const fileSchema = z.strictObject({
  version: z.literal(1),
  fileId: z.uuid(),
  connectionId: z.uuid(),
  organizationId: z.uuid(),
  userId: z.uuid(),
  content: z.string(),
  format: z.enum(['csv', 'json']),
  mapping: importMappingSchema,
  namespace: z.string(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  ownAnalytics: z.literal(true),
  ownPersonalization: z.boolean(),
  state: z.enum(['pending', 'processing', 'review', 'complete', 'failed']),
  document: z.json().nullable(),
  receipts: z.record(z.string(), z.json()),
});
export type RetainedPurchaseFileView = z.infer<typeof fileSchema>;
const savedFilesSchema = z.array(
  z.strictObject({
    fileId: z.uuid(),
    namespace: z.string(),
    state: z.string(),
    receivedAt: z.string(),
  }),
);
export type SavedPurchaseFile = z.infer<typeof savedFilesSchema>[number];
export async function listPurchaseFiles(sb: Client): Promise<SavedPurchaseFile[]> {
  const { data, error } = await sb.rpc('list_purchase_files_v1');
  check(error);
  return savedFilesSchema.parse(data);
}
const targetsSchema = z.array(
  z.strictObject({
    eventId: z.uuid(),
    kind: z.string(),
    date: z.string(),
    supplier: z.string(),
    amountMinor: z.string(),
    currency: z.string(),
    exponent: z.number().int(),
  }),
);
export type PurchaseFileTarget = z.infer<typeof targetsSchema>[number];
export async function purchaseFileTargets(sb: Client, fileId: string, recordId: string) {
  const { data, error } = await sb.rpc('purchase_file_targets_v1', {
    p_file: z.uuid().parse(fileId),
    p_record_id: z.string().min(1).max(150).parse(recordId),
  });
  check(error);
  return targetsSchema.parse(data);
}
function check(error: { code?: string } | null) {
  if (error)
    throw new SourceProcessingError(
      error.code === '42501' ? 'forbidden' : error.code === '23505' ? 'conflict' : 'unavailable',
    );
}
export async function readPurchaseFile(sb: Client, scope: ManualImportScope, fileId: string) {
  const { data, error } = await sb.rpc('read_purchase_file_v1', { p_file: z.uuid().parse(fileId) });
  check(error);
  const parsed = fileSchema.safeParse(data);
  if (!parsed.success) throw new SourceProcessingError('unavailable');
  const file = parsed.data;
  if (
    file.organizationId !== scope.organizationId ||
    file.userId !== scope.userId ||
    file.fileId !== fileId
  )
    throw new SourceProcessingError('forbidden');
  if (createHash('sha256').update(file.content).digest('hex') !== file.hash)
    throw new SourceProcessingError('conflict');
  return file;
}

/** The worker parses the stored original, never financial rows from an HTTP body.
 * The service client cannot call the final financial confirmation transaction. */
export async function stageRetainedPurchaseFile(
  worker: Client,
  connectionId: string,
  fileId: string,
) {
  const lease = await acquireSourceLease(worker, connectionId, 'file');
  if (!lease) throw new SourceProcessingError('conflict');
  let claimed = false;
  let failure: 'invalid_source' | 'provider_unavailable' = 'provider_unavailable';
  let releaseError: 'invalid_source' | 'provider_unavailable' | undefined;
  try {
    const { data, error } = await worker.rpc('claim_purchase_file_v1', {
      p_connection: connectionId,
      p_token: lease.token,
      p_file: fileId,
    });
    check(error);
    const claim = z
      .strictObject({
        fileId: z.uuid(),
        payload: retainedPayloadSchema,
        document: z.json().nullable(),
      })
      .parse(data);
    claimed = claim.document === null;
    if (
      claim.fileId !== fileId ||
      createHash('sha256').update(claim.payload.content).digest('hex') !== claim.payload.fileHash
    ) {
      failure = 'invalid_source';
      throw new SourceProcessingError('conflict');
    }
    const { content, format, mapping } = claim.payload;
    const document = previewPurchaseFile({ content, format, mapping });
    if (!document.ready || document.records.length === 0) {
      failure = 'invalid_source';
      throw new SourceProcessingError('conflict');
    }
    const staged = await worker.rpc('stage_purchase_file_v1', {
      p_connection: connectionId,
      p_token: lease.token,
      p_file: fileId,
      p_hash: claim.payload.fileHash,
      p_document: document,
    });
    check(staged.error);
  } catch (error) {
    releaseError = failure;
    if (claimed) {
      // SQL checks the still-live lease. If a pause/removal/crash fenced it,
      // the durable claim remains recoverable; never fabricate a success receipt.
      await worker.rpc('source_fail_v1', {
        p_connection: connectionId,
        p_token: lease.token,
        p_intake: fileId,
        p_code: failure,
      });
    }
    throw error;
  } finally {
    await releaseSourceLease(worker, lease, releaseError);
  }
}

export async function prepareRetainedPurchaseFile(
  sb: Client,
  worker: Client,
  scope: ManualImportScope,
  fileId: string,
) {
  const file = await readPurchaseFile(sb, scope, fileId);
  if (file.document === null) {
    await stageRetainedPurchaseFile(worker, file.connectionId, file.fileId);
    return readPurchaseFile(sb, scope, fileId);
  }
  return file;
}

export async function retainPurchaseFile(
  sb: Client,
  worker: Client,
  scope: ManualImportScope,
  input: unknown,
) {
  const request = retainPurchaseFileSchema.parse(input);
  const preview = previewPurchaseFile({
    content: request.content,
    format: request.format,
    mapping: request.mapping,
  });
  if (!preview.ready || preview.records.length === 0) throw new SourceProcessingError('conflict');
  const { cohortAuthorizationId, ...fileInput } = request;
  const { data, error } = cohortAuthorizationId
    ? await sb.rpc('retain_purchase_file_v2', {
        p_input: fileInput,
        p_authorization: cohortAuthorizationId,
      })
    : await sb.rpc('retain_purchase_file_v1', { p_input: fileInput });
  check(error);
  const receipt = z
    .strictObject({
      version: z.literal(1),
      fileId: z.uuid(),
      connectionId: z.uuid(),
      hash: z.string(),
    })
    .parse(data);
  // Read through the caller's auth before using a privileged worker. SQL repeats
  // the current operator/source checks under its own lock at stage and confirm.
  await readPurchaseFile(sb, scope, receipt.fileId);
  await stageRetainedPurchaseFile(worker, receipt.connectionId, receipt.fileId);
  return readPurchaseFile(sb, scope, receipt.fileId);
}

export function purchaseFileSource(sb: Client): ManualImportSource {
  return {
    async readAuthorized(scope, fileId): Promise<RetainedPurchaseFile> {
      const file = await readPurchaseFile(sb, scope, fileId);
      if (file.document === null) throw new SourceProcessingError('conflict');
      return { ...file, bytes: Buffer.from(file.content, 'utf8') };
    },
    async assertActive(scope, file) {
      await readPurchaseFile(sb, scope, file.fileId);
    },
  };
}

export async function confirmRetainedPurchaseFile(
  sb: Client,
  scope: ManualImportScope,
  fileId: string,
  input: unknown,
) {
  const body = z
    .strictObject({
      expectedHash: z.string().regex(/^[a-f0-9]{64}$/),
      reviewed: z.literal(true),
      decisions: z.array(z.unknown()).max(500),
    })
    .parse(input);
  const file = await readPurchaseFile(sb, scope, fileId);
  return importPurchaseFile(sb, scope, purchaseFileSource(sb), {
    ...body,
    fileId,
    mapping: file.mapping,
  });
}
