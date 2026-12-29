import 'server-only';
import { z } from 'zod';
import { fail } from '@/lib/api/respond';
import { logger } from '@/lib/logger';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { createClient } from '@/lib/supabase/server';
import {
  REQUEST_BODY_MAX_BYTES,
  exceedsUploadLimit,
  tooLargeMessage,
  type UploadResource,
} from './limits';
import { UPLOAD_RESOURCES } from './resources';

/**
 * The server half of the two-path upload seam.
 *
 * Small files ride the ordinary multipart request. Anything bigger than
 * `REQUEST_BODY_MAX_BYTES` never touches a function — the browser gets a signed
 * upload URL from `createDirectUpload`, PUTs the bytes straight to Supabase
 * Storage, and then sends only the resulting key. `resolveUpload` accepts either
 * shape so each route stays a couple of lines long and there is exactly ONE place
 * that decides whether a caller may read a given key.
 */

export interface DirectUploadTicket {
  bucket: string;
  key: string;
  /** Scoped to this exact key; useless for writing anywhere else. */
  token: string;
}

/**
 * Mint a signed upload URL for `resource` at a key derived from the caller's org
 * (and user). The key is built server-side and returned to the browser — the
 * browser never proposes one, so it cannot aim an upload at another tenant.
 */
export async function createDirectUpload(args: {
  resource: UploadResource;
  orgId: string;
  userId: string;
  fileName: string;
  mime: string;
  replayId?: string;
}): Promise<DirectUploadTicket> {
  const spec = UPLOAD_RESOURCES[args.resource];
  const keyArgs = {
    orgId: args.orgId,
    userId: args.userId,
    fileName: args.fileName,
    mime: args.mime,
  };
  const key =
    args.replayId === undefined
      ? spec.buildKey(keyArgs)
      : spec.buildReplayKey?.({ ...keyArgs, replayId: args.replayId });
  if (key === undefined) throw new Error('Replay signing is unavailable for this upload resource');

  const admin = createServiceRoleClient();
  const { data, error } = await admin.storage.from(spec.bucket).createSignedUploadUrl(key);
  if (error || !data) {
    throw error ?? new Error('Could not create a signed upload URL');
  }

  return { bucket: spec.bucket, key, token: data.token };
}

interface ResolvedUpload {
  bytes: Buffer;
  mime: string;
  fileName: string;
  /** The Storage key when the bytes came via the direct path; null for multipart. */
  storageKey: string | null;
}

export type ResolveUploadResult =
  { ok: true; upload: ResolvedUpload } | { ok: false; response: Response };

/**
 * First value that is present AND non-empty, else `fallback`.
 *
 * `??` won't do here: a Blob's `type` and an omitted client field both surface as
 * empty strings, which are not nullish, so nullish-coalescing would happily
 * return `''` as the MIME type.
 */
function firstNonEmpty(values: (string | undefined | null)[], fallback: string): string {
  for (const value of values) {
    if (value !== undefined && value !== null && value.trim() !== '') return value;
  }
  return fallback;
}

const directBodySchema = z.object({
  upload_key: z.string().min(1).max(512),
  mime: z.string().max(128).optional(),
  file_name: z.string().max(255).optional(),
});

/**
 * Read the uploaded file out of `req`, whichever path it arrived on.
 *
 * JSON body  → `{ upload_key }`: the key is checked against the caller's org
 *              BEFORE the bytes are fetched, then downloaded with the service
 *              role. A key outside the caller's prefix gets a 404 (not a 403) so
 *              the response can't be used to probe whether it exists.
 * multipart  → the file field, capped at `REQUEST_BODY_MAX_BYTES`. Anything
 *              larger would already have been killed at the edge, so a request
 *              that reaches this check is a client that skipped the size gate.
 */
export async function resolveUpload(
  req: Request,
  ctx: { resource: UploadResource; orgId: string; userId?: string },
): Promise<ResolveUploadResult> {
  const spec = UPLOAD_RESOURCES[ctx.resource];
  const contentType = req.headers.get('content-type') ?? '';

  if (contentType.includes('application/json')) {
    const parsed = directBodySchema.safeParse(await req.json());
    if (!parsed.success) {
      return { ok: false, response: fail('Missing upload reference', 422) };
    }
    const { upload_key: key } = parsed.data;

    // THE tenant boundary for the direct path. Everything else in this function
    // trusts that this ran.
    if (!spec.ownsKey(key, ctx.orgId, ctx.userId)) {
      logger.warn('upload: rejected storage key outside the caller org', {
        organization_id: ctx.orgId,
        resource: ctx.resource,
      });
      return { ok: false, response: fail('Upload not found', 404, 'upload_not_found') };
    }

    const admin = createServiceRoleClient();
    if (ctx.resource === 'invoice') {
      // Service-role downloads bypass Storage RLS. Preserve private financial
      // source access even when a legacy OCR/guest route reuses an upload key.
      const protectedSource = await admin.rpc('invoice_capture_source_protected_v1', {
        p_org: ctx.orgId,
        p_path: key,
      });
      if (protectedSource.error || typeof protectedSource.data !== 'boolean')
        return {
          ok: false,
          response: fail('Source access could not be verified', 503, 'source_unavailable'),
        };
      if (protectedSource.data) {
        const allowed = await (
          await createClient()
        ).rpc('invoice_capture_source_allowed_v1', { p_path: key });
        if (allowed.error || allowed.data !== true)
          return { ok: false, response: fail('Upload not found', 404, 'upload_not_found') };
      }
    }
    const { data, error } = await admin.storage.from(spec.bucket).download(key);
    if (error || !data) {
      logger.warn('upload: signed upload key could not be read back', {
        organization_id: ctx.orgId,
        resource: ctx.resource,
        message: error?.message,
      });
      return { ok: false, response: fail('Upload not found', 404, 'upload_not_found') };
    }

    const bytes = Buffer.from(await data.arrayBuffer());
    if (bytes.byteLength === 0) {
      return { ok: false, response: fail('That file is empty', 422) };
    }
    // The bucket is the only thing that bounded this write, so re-check against
    // the product limit now that we know the real size.
    if (exceedsUploadLimit(bytes.byteLength, ctx.resource)) {
      return { ok: false, response: fail(tooLargeMessage(ctx.resource), 413) };
    }

    return {
      ok: true,
      upload: {
        bytes,
        mime: firstNonEmpty([parsed.data.mime, data.type], 'application/octet-stream'),
        fileName: firstNonEmpty([parsed.data.file_name, key.split('/').pop()], 'upload'),
        storageKey: key,
      },
    };
  }

  const form = await req.formData();
  const file = form.get('file');
  if (!(file instanceof File)) {
    return { ok: false, response: fail('Missing file', 422) };
  }
  if (file.size === 0) {
    return { ok: false, response: fail('That file is empty', 422) };
  }
  if (file.size > REQUEST_BODY_MAX_BYTES) {
    // Reaching here means the client didn't use the direct path it should have.
    return {
      ok: false,
      response: fail(
        'That file is too large to send in one request. Retry — it will upload directly.',
        413,
        'use_direct_upload',
      ),
    };
  }

  return {
    ok: true,
    upload: {
      bytes: Buffer.from(await file.arrayBuffer()),
      mime: file.type || 'application/octet-stream',
      fileName: file.name || 'upload',
      storageKey: null,
    },
  };
}
