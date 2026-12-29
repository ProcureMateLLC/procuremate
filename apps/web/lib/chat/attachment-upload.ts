import { randomUUID } from 'node:crypto';
import type { SessionContext } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok, failInternal } from '@/lib/api/respond';
import { isHeic, heicToJpeg } from '@/lib/images/heic';
import { resolveUpload } from '@/lib/uploads/server';

const ALLOWED = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/webp',
]);
const BUCKET = 'chat-attachments';

export async function uploadChatAttachment(req: Request, session: SessionContext) {
  try {
    const resolved = await resolveUpload(req, {
      resource: 'chat-attachment',
      orgId: session.organizationId,
      userId: session.userId,
    });
    if (!resolved.ok) return resolved.response;

    let bytes = resolved.upload.bytes;
    let mime = resolved.upload.mime;
    let name = resolved.upload.fileName;

    // Convert HEIC/HEIF to JPEG — iPhone camera-roll photos may arrive in this
    // format, which browsers and most downstream viewers cannot render.
    let converted = false;
    if (isHeic(mime, name)) {
      try {
        bytes = await heicToJpeg(bytes);
        mime = 'image/jpeg';
        name = name.replace(/\.(heic|heif)$/i, '.jpg');
        converted = true;
      } catch {
        return fail('Could not read that HEIC photo — try a JPEG, PNG, or PDF.', 422);
      }
    }

    if (!ALLOWED.has(mime)) return fail('Unsupported file type', 422);

    const supabase = await createClient();

    // A direct upload already sits in this bucket at a key scoped to the caller's
    // org; uploading again would only duplicate it. HEIC is the exception — the
    // converted JPEG is a different object and has to be written.
    let path: string;
    if (resolved.upload.storageKey && !converted) {
      path = resolved.upload.storageKey;
    } else {
      const safeName = name.replace(/[^\w.\-]/g, '_').slice(0, 120) || 'attachment';
      path = `org/${session.organizationId}/${session.userId}_${randomUUID()}-${safeName}`;
      const { error: upErr } = await supabase.storage
        .from(BUCKET)
        .upload(path, bytes, { contentType: mime, upsert: false });
      if (upErr) return failInternal(upErr);
    }

    const { data: signed } = await supabase.storage
      .from(BUCKET)
      .createSignedUrl(path, 60 * 60 * 24);

    return ok({
      attachment: { path, mime, name },
      signedUrl: signed?.signedUrl ?? null,
    });
  } catch (err) {
    return fromError(err);
  }
}
