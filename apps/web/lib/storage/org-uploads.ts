import 'server-only';
import { randomUUID } from 'node:crypto';

/**
 * Tenant-isolated image storage (PM-322). One private bucket, path-partitioned
 * per org and per user, enforced by storage RLS (migration
 * 20260709124500_org_uploads_bucket_rls) — NOT by convention alone.
 *
 * Object key convention (documented for the vision pipeline, item photos, and
 * invoice receiving to follow):
 *
 *     {org_id}/{user_id}/{resource}/{uuid}.{ext}
 *
 * The org/user segments MUST come from the authenticated session — never from
 * client input. The storage policies key off exactly these first two segments,
 * so building the key from the session is what makes them defense-in-depth.
 */

export const ORG_UPLOADS_BUCKET = 'org-uploads';

/** Bucket-level cap (mirrors the migration's file_size_limit). */
export const ORG_UPLOADS_MAX_BYTES = 8 * 1024 * 1024;

/** Allowed image MIME types (mirrors the migration's allowed_mime_types). */
export const ORG_UPLOADS_ALLOWED_MIME = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
] as const;
export type OrgUploadMime = (typeof ORG_UPLOADS_ALLOWED_MIME)[number];

/** Logical resource folders under a user's prefix. Keep this list tight. */
export type OrgUploadResource = 'scans' | 'items' | 'invoices';

const EXT_BY_MIME: Record<OrgUploadMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

export function isAllowedOrgUploadMime(mime: string): mime is OrgUploadMime {
  return (ORG_UPLOADS_ALLOWED_MIME as readonly string[]).includes(mime);
}

/**
 * Build a storage object key under the tenant-isolation convention. `orgId` and
 * `userId` MUST come from the authenticated session (the RLS keys off segments
 * [1] and [2]). `uuid` is injectable for tests; production omits it.
 */
export function orgUploadKey(args: {
  orgId: string;
  userId: string;
  resource: OrgUploadResource;
  mime: OrgUploadMime;
  uuid?: string;
}): string {
  const uuid = args.uuid ?? randomUUID();
  return `${args.orgId}/${args.userId}/${args.resource}/${uuid}.${EXT_BY_MIME[args.mime]}`;
}
