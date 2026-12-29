import 'server-only';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { logger } from '@/lib/logger';
import {
  ORG_UPLOADS_BUCKET,
  ORG_UPLOADS_MAX_BYTES,
  isAllowedOrgUploadMime,
  orgUploadKey,
  type OrgUploadMime,
} from './org-uploads';

/**
 * Archive a scanned/captured image to the tenant-isolated `org-uploads` bucket
 * (resource `scans/`) and record a first-class `scan_uploads` row — the single
 * server-side seam every image-receiving route calls so that EVERY picture is
 * stored, in the same request that scanned it, regardless of which engine ran or
 * whether identification succeeded.
 *
 * Design:
 *  - The object key is `{org}/{user}/scans/{sha256(bytes)}.{ext}`. The org/user
 *    segments MUST come from the authenticated session (never client input); the
 *    bucket's storage RLS keys off exactly those two segments
 *    (migration 20260709124500), so a session-derived key is defense-in-depth.
 *  - Keying by the CONTENT HASH (+ `upsert: true`) makes re-archiving the same
 *    bytes idempotent: an offline-retry replay or the same shelf shot twice collapse
 *    to one object instead of piling up duplicates.
 *  - NON-FATAL BY CONTRACT: this never throws. A storage/telemetry hiccup must not
 *    break the scan it rode in on. Every failure is logged (so a chronic archival
 *    gap is observable in Sentry/Vercel, not silent) and the function returns null.
 *
 * Pass the request's AUTHENTICATED Supabase client: the org-uploads insert policy
 * already scopes a user to their own org/user prefix, so no service-role bypass is
 * needed. Returns the stored key, or null if nothing was stored.
 */
export async function archiveScanImage(
  supabase: SupabaseClient<Database>,
  args: { orgId: string; userId: string; bytes: Buffer; mime: string; source: string },
): Promise<{ key: string } | null> {
  // Authed path: key sits under {org}/{uid}/ and the session-scoped RPC records
  // it. The org-uploads INSERT policy already confines a user to their own
  // prefix, so the authenticated client is enough (no service-role bypass).
  return archiveImage(
    supabase,
    {
      orgId: args.orgId,
      keyUser: args.userId,
      bytes: args.bytes,
      mime: args.mime,
      source: args.source,
    },
    (key, mime, byteSize) =>
      supabase.rpc('record_scan_upload', {
        p_storage_key: key,
        p_source: args.source,
        p_mime: mime,
        p_byte_size: byteSize,
      }),
  );
}

/**
 * Guest (room-QR, no-login) twin of {@link archiveScanImage}. A guest has no
 * `auth.uid()`, so:
 *  - the object is written under `{org}/guest/scans/{hash}` via the SERVICE-ROLE
 *    client — the org-uploads INSERT policy needs `foldername[2] = auth.uid()`,
 *    which a guest can't satisfy, so the write must bypass RLS. Admins still read
 *    these back: `org_uploads_read` is org-scoped only (`foldername[1] = org`).
 *  - indexing goes through `record_guest_scan_upload` (service-role RPC that
 *    takes the org explicitly and permits a null uploaded_by, migration
 *    20260723140000) rather than the session-bound `record_scan_upload`.
 *
 * Pass the SERVICE-ROLE client. Same non-fatal contract: never throws, logs,
 * returns the stored key or null.
 */
export async function archiveGuestScanImage(
  admin: SupabaseClient<Database>,
  args: { orgId: string; roomId: string; bytes: Buffer; mime: string; source: string },
): Promise<{ key: string } | null> {
  return archiveImage(
    admin,
    {
      orgId: args.orgId,
      keyUser: 'guest',
      bytes: args.bytes,
      mime: args.mime,
      source: args.source,
    },
    (key, mime, byteSize) =>
      admin.rpc('record_guest_scan_upload', {
        p_org: args.orgId,
        p_storage_key: key,
        p_source: args.source,
        p_mime: mime,
        p_byte_size: byteSize,
      }),
  );
}

/**
 * Shared archive core for the authed and guest paths. Validates size/mime,
 * content-hashes the bytes into a `{org}/{keyUser}/scans/{hash}` key, uploads to
 * org-uploads (upsert — idempotent per content), then runs the caller's index
 * writer. Non-fatal by contract: never throws, logs every failure, returns the
 * key or null. The two paths differ only in the storage client and which
 * `scan_uploads` writer RPC indexes the row.
 */
async function archiveImage(
  client: SupabaseClient<Database>,
  args: { orgId: string; keyUser: string; bytes: Buffer; mime: string; source: string },
  index: (
    key: string,
    mime: OrgUploadMime,
    byteSize: number,
  ) => PromiseLike<{ error: { message: string } | null }>,
): Promise<{ key: string } | null> {
  try {
    const { orgId, keyUser, bytes, source } = args;

    if (bytes.byteLength === 0) {
      logger.warn('archive-scan: empty image skipped', { organization_id: orgId, source });
      return null;
    }
    if (bytes.byteLength > ORG_UPLOADS_MAX_BYTES) {
      logger.warn('archive-scan: image over bucket cap skipped', {
        organization_id: orgId,
        source,
        bytes: bytes.byteLength,
      });
      return null;
    }

    // The scan routes accept a few formats the bucket doesn't (e.g. gif); the bytes
    // are stored as-is and the contentType is what the bucket validates against, so
    // fall a disallowed mime back to jpeg's extension to keep them consistent.
    const mime: OrgUploadMime = isAllowedOrgUploadMime(args.mime) ? args.mime : 'image/jpeg';
    const hash = createHash('sha256').update(bytes).digest('hex');
    const key = orgUploadKey({ orgId, userId: keyUser, resource: 'scans', mime, uuid: hash });

    const { error: upErr } = await client.storage
      .from(ORG_UPLOADS_BUCKET)
      .upload(key, bytes, { contentType: mime, upsert: true });
    if (upErr) {
      logger.error('archive-scan: storage upload failed', {
        organization_id: orgId,
        source,
        message: upErr.message,
      });
      return null;
    }

    // Index the archived object as a queryable row (best-effort — the image is
    // already stored). The RPC forces/validates the org prefix and rejects a key
    // outside it (migrations 20260710190000 + 20260723140000).
    const { error: recErr } = await index(key, mime, bytes.byteLength);
    if (recErr) {
      logger.error('archive-scan: record_scan_upload failed', {
        organization_id: orgId,
        source,
        message: recErr.message,
      });
    }

    return { key };
  } catch (e) {
    logger.error('archive-scan: unexpected failure', {
      organization_id: args.orgId,
      source: args.source,
      message: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}
