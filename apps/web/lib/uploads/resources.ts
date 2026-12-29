import 'server-only';
import {
  buildMobileInvoiceUploadObjectName,
  buildMobileShelfUploadObjectName,
} from '@procuremate/shared-types';
import { randomUUID } from 'node:crypto';
import {
  ORG_UPLOADS_BUCKET,
  isAllowedOrgUploadMime,
  orgUploadKey,
} from '@/lib/storage/org-uploads';
import { safeInvoiceName } from '@/lib/invoices/store-file';
import type { UploadResource } from './limits';

/**
 * Where each upload resource lives, and — critically — how to tell whether a
 * client-supplied storage key belongs to the caller's org.
 *
 * `buildKey` and `ownsKey` are deliberately defined side by side for each
 * resource. The direct-upload flow hands the browser a key, and the browser hands
 * it back on the follow-up request; if the two functions ever disagreed about the
 * key's shape, `ownsKey` would either reject legitimate uploads or — far worse —
 * wave through a key pointing into ANOTHER TENANT's prefix. Keeping them adjacent
 * (and covering both with the same tests) is what stops that drift.
 *
 * The org/user segments always come from the session or the room-QR grant. They
 * are never read from client input.
 */

export interface UploadResourceSpec {
  bucket: string;
  /** Build the storage key an upload will be written to. */
  buildKey(args: { orgId: string; userId: string; fileName: string; mime: string }): string;
  buildReplayKey?: (args: {
    orgId: string;
    userId: string;
    fileName: string;
    mime: string;
    replayId: string;
  }) => string;
  /**
   * True when `key` sits inside `orgId`'s prefix. Guards every client-supplied
   * key before we read those bytes back — this is the tenant boundary.
   */
  ownsKey(key: string, orgId: string, userId?: string): boolean;
}

/**
 * Reject traversal and absolute keys before any prefix comparison.
 *
 * Traversal is a property of path SEGMENTS, not of the substring "..": a file
 * genuinely named `report..final.pdf` is harmless, and rejecting it here would
 * bounce uploads whose keys we built ourselves. So this rejects a segment that is
 * exactly `.` or `..`, plus empty segments (which also covers a leading `/` and
 * any `//`).
 */
function isWellFormedKey(key: string): boolean {
  if (key.length === 0 || key.length > 512) return false;
  if (key.includes('\\') || key.includes('\0')) return false;
  return key.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function safeFileName(name: string, fallback: string): string {
  return name.replace(/[^\w.\-]/g, '_').slice(0, 120) || fallback;
}

export const UPLOAD_RESOURCES: Record<UploadResource, UploadResourceSpec> = {
  // `{org}/{user}/scans/{server-owned-name}.jpg` — the convention storage RLS keys off
  // (migration 20260709124500), so org is segment 0.
  'shelf-photo': {
    bucket: ORG_UPLOADS_BUCKET,
    buildKey: ({ orgId, userId, mime }) =>
      orgUploadKey({
        orgId,
        userId,
        resource: 'scans',
        // The bucket's allowed_mime_types is narrower than what the scan routes
        // accept; store an unlisted type under jpeg's extension, matching what
        // archive-scan already does with the bytes.
        mime: isAllowedOrgUploadMime(mime) ? mime : 'image/jpeg',
      }),
    buildReplayKey: ({ orgId, userId, replayId }) => {
      return `${orgId}/${userId}/scans/${buildMobileShelfUploadObjectName(replayId)}`;
    },
    ownsKey: (key, orgId, userId) => {
      if (!isWellFormedKey(key)) return false;
      const parts = key.split('/');
      return parts[0] === orgId && (userId === undefined || parts[1] === userId);
    },
  },

  // `org/{orgId}/{ts}-{uuid}-{name}` — matches lib/invoices/store-file.ts, so
  // org is segment 1.
  invoice: {
    bucket: 'invoices',
    buildKey: ({ orgId, fileName }) =>
      `org/${orgId}/${Date.now()}-${randomUUID()}-${safeInvoiceName(fileName)}`,
    buildReplayKey: ({ orgId, userId, replayId }) =>
      `org/${orgId}/mobile/${userId}/${buildMobileInvoiceUploadObjectName(replayId)}`,
    ownsKey: (key, orgId) => {
      if (!isWellFormedKey(key)) return false;
      const parts = key.split('/');
      return parts[0] === 'org' && parts[1] === orgId;
    },
  },

  // Private to the conversation author, including signed direct uploads.
  'chat-attachment': {
    bucket: 'chat-attachments',
    buildKey: ({ orgId, userId, fileName }) =>
      `org/${orgId}/${userId}_${randomUUID()}-${safeFileName(fileName, 'attachment')}`,
    ownsKey: (key, orgId, userId) => {
      if (!isWellFormedKey(key)) return false;
      const parts = key.split('/');
      return (
        parts[0] === 'org' &&
        parts[1] === orgId &&
        !!userId &&
        parts[2]?.startsWith(`${userId}_`) === true &&
        parts.length === 3
      );
    },
  },
};
