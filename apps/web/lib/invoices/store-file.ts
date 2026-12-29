import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';

/**
 * Sanitize a client-supplied filename into a storage-safe suffix. Strips
 * anything but word chars/dot/dash, caps the length, and normalizes an iOS
 * HEIC/HEIF extension to `.jpg` (callers convert the bytes before storing).
 */
export function safeInvoiceName(name: string): string {
  return (name.replace(/[^\w.\-]/g, '_').slice(0, 120) || 'invoice').replace(
    /\.(heic|heif)$/i,
    '.jpg',
  );
}

export interface StoredInvoiceFile {
  path: string;
  signedUrl: string | null;
}

/**
 * Persist an uploaded invoice file to the private `invoices` bucket under the
 * org prefix (`org/{orgId}/...`) and return its path plus a long-lived signed
 * URL. The single storage seam for both the authed extract route and the
 * room-QR guest route, so every invoice upload lands the same way.
 *
 * Pass the SERVICE-ROLE client: the invoices bucket is written server-side
 * (the guest path has no session, and the authed path already used service-role
 * here). Throws on upload failure so the caller decides whether that's fatal
 * (authed extract) or best-effort (guest).
 */
export async function storeInvoiceFile(
  admin: SupabaseClient<Database>,
  args: { orgId: string; buffer: Buffer; mime: string; fileName: string },
): Promise<StoredInvoiceFile> {
  const path = `org/${args.orgId}/${Date.now()}-${randomUUID()}-${safeInvoiceName(args.fileName)}`;
  const { error } = await admin.storage
    .from('invoices')
    .upload(path, args.buffer, { contentType: args.mime, upsert: false });
  if (error) throw error;

  return { path, signedUrl: await signInvoiceFile(admin, path) };
}

/**
 * Long-lived signed URL for an invoice object that is ALREADY in the bucket.
 *
 * Needed by the direct-to-Storage path: a file too large for a function body is
 * uploaded by the browser on a signed URL, so by the time the extract route runs
 * the object exists and re-uploading it would only duplicate it. Returns null if
 * the URL can't be minted — callers treat the preview link as optional.
 */
export async function signInvoiceFile(
  admin: SupabaseClient<Database>,
  path: string,
): Promise<string | null> {
  const { data } = await admin.storage.from('invoices').createSignedUrl(path, 60 * 60 * 24 * 30);
  return data?.signedUrl ?? null;
}

/** Source paths come from the protected SQL claim before this write. No signed
 * URL is issued and a retry never replaces different evidence at the same key. */
export async function storeSourceInvoiceFile(
  admin: SupabaseClient<Database>,
  args: { path: string; orgId: string; bytes: Buffer; mime: string },
): Promise<void> {
  if (
    !args.path.startsWith(`org/${args.orgId}/source/`) ||
    !/^org\/[a-f0-9-]+\/source\/[a-f0-9-]+\.(pdf|png|jpg|webp|mail-evidence\.txt)$/.test(args.path)
  )
    throw new Error('Invalid source evidence path');
  const bucket = admin.storage.from('invoices');
  const uploaded = await bucket.upload(args.path, args.bytes, {
    contentType: args.mime,
    upsert: false,
  });
  if (!uploaded.error) return;
  if (!['409', '400'].includes(String((uploaded.error as { statusCode?: string }).statusCode)))
    throw uploaded.error;
  const existing = await bucket.download(args.path);
  if (existing.error || !existing.data) throw new Error('Retained source unavailable');
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  if (digest(Buffer.from(await existing.data.arrayBuffer())) !== digest(args.bytes))
    throw new Error('Retained source changed');
}
