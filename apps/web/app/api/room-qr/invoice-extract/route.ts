// POST /api/room-qr/invoice-extract — guest (no-login) invoice extraction.
// Requires a valid room-QR grant cookie. Maps InvoiceExtraction.lines to
// { name, quantity, unit } items for the guest upload confirm flow.
import { type NextRequest } from 'next/server';
import { ok, fail, fromError } from '@/lib/api/respond';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { extractInvoice } from '@/lib/claude/invoice-extraction';
import { readGuestGrant } from '@/lib/room-qr/guest-auth';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { storeInvoiceFile } from '@/lib/invoices/store-file';
import { resolveUpload } from '@/lib/uploads/server';
import { logger } from '@/lib/logger';
import { InvoiceReviewRequired } from '@/lib/invoices/invoice-document';

export const runtime = 'nodejs';
export const maxDuration = 300;

const VISION_MIME = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;

  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');

  const limited = await checkRateLimit(rateLimiters.ai, `roomqr:invoice:${grant.roomId}`);
  if (limited) return limited;

  const noCredit = await assertAiCredit(grant.orgId);

  if (noCredit) return noCredit;

  if (!process.env.ANTHROPIC_API_KEY) {
    return fail('Invoice OCR is not configured. Set ANTHROPIC_API_KEY.', 503);
  }

  try {
    // A scanned invoice PDF routinely exceeds the function body limit, so this
    // accepts either an inline file or a key the browser uploaded straight to
    // the invoices bucket.
    const resolved = await resolveUpload(req, { resource: 'invoice', orgId: grant.orgId });
    if (!resolved.ok) return resolved.response;

    const { bytes: buffer, mime: mimeType, fileName, storageKey } = resolved.upload;
    if (!VISION_MIME.has(mimeType)) {
      return fail(`Unsupported file type: ${mimeType || fileName}`, 415);
    }

    // Persist the guest's original file to the invoices bucket in the SAME
    // request, mirroring the authed /api/invoices/extract path so a room-QR
    // upload is stored too. Best-effort: a storage hiccup must not block the
    // guest's add-stock flow, but it's logged loudly (never silently dropped).
    // A direct upload already landed in that bucket — storing it again would
    // just duplicate the object.
    if (!storageKey) {
      try {
        await storeInvoiceFile(createServiceRoleClient(), {
          orgId: grant.orgId,
          buffer,
          mime: mimeType,
          fileName,
        });
      } catch (storeErr) {
        logger.error('room-qr invoice-extract: storage upload failed', {
          organization_id: grant.orgId,
          room_id: grant.roomId,
          message: storeErr instanceof Error ? storeErr.message : String(storeErr),
        });
      }
    }

    const extraction = await extractInvoice(buffer, mimeType, { orgId: grant.orgId });

    const items = extraction.lines
      .filter((l) => l.description?.trim())
      .map((l) => ({
        name: l.description.trim(),
        quantity: l.quantity,
        unit: 'each',
      }));

    return ok({ items });
  } catch (err) {
    if (err instanceof InvoiceReviewRequired)
      return fail(err.message, 422, 'invoice_review_required');
    return fromError(err);
  }
}
