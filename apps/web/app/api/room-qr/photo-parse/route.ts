// POST /api/room-qr/photo-parse — guest (no-login) version of /api/inventory/photo-parse.
// Requires a valid room-QR grant cookie; derives vertical from the grant.
import { type NextRequest } from 'next/server';
import { ok, fail, fromError } from '@/lib/api/respond';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { getAnthropic, VISION_MODEL } from '@/lib/claude/client';
import { recordAiUsage } from '@/lib/ai-credit/record';
import { buildPhotoParsePrompt } from '@/lib/claude/prompts';
import { parseItemsJson } from '@/lib/claude/parse-items-json';
import { readGuestGrant } from '@/lib/room-qr/guest-auth';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { archiveGuestScanImage } from '@/lib/storage/archive-scan';
import { resolveUpload } from '@/lib/uploads/server';
import { isScanImageMime, type ScanImageMime } from '@/lib/uploads/limits';
import type { Vertical } from '@procuremate/shared-types';

export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;

  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');

  const limited = await checkRateLimit(rateLimiters.ai, `roomqr:photo:${grant.roomId}`);
  if (limited) return limited;

  const noCredit = await assertAiCredit(grant.orgId);

  if (noCredit) return noCredit;

  try {
    // Small photos arrive inline; anything over the function body limit was
    // uploaded straight to Storage and arrives as a key scoped to this org.
    const resolved = await resolveUpload(req, {
      resource: 'shelf-photo',
      orgId: grant.orgId,
    });
    if (!resolved.ok) return resolved.response;

    const mimeType = resolved.upload.mime as ScanImageMime;
    if (!isScanImageMime(mimeType)) {
      return fail('Use PNG, JPEG, WEBP, or GIF', 415);
    }

    const buf = resolved.upload.bytes;
    const base64 = buf.toString('base64');

    // Archive the guest's original in the SAME request (parallel to Claude,
    // awaited below) so every room-QR upload is stored just like the authed
    // /api/inventory/photo-parse path. A guest has no auth.uid(), so this goes
    // through the service-role seam under {org}/guest/scans/. Non-fatal + logged.
    const archived = archiveGuestScanImage(createServiceRoleClient(), {
      orgId: grant.orgId,
      roomId: grant.roomId,
      bytes: buf,
      mime: mimeType,
      source: 'room_qr_photo',
    });

    try {
      const prompt = buildPhotoParsePrompt(grant.vertical as Vertical);
      const client = getAnthropic();
      const res = await client.messages.create({
        model: VISION_MODEL,
        max_tokens: 1024,
        metadata: { user_id: 'web:room-qr-photo' },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 } },
              { type: 'text', text: prompt },
            ],
          },
        ],
      });
      await recordAiUsage({
        orgId: grant.orgId,
        model: res.model,
        kind: 'vision',
        usage: res.usage,
      });

      const text = res.content.find((b) => b.type === 'text');
      if (text?.type !== 'text') return fail('Empty AI response', 502);
      return ok(parseItemsJson(text.text));
    } finally {
      // Ensure the archive completes within the request (serverless freezes on
      // return); archiveGuestScanImage never throws, so this can't mask a scan error.
      await archived;
    }
  } catch (err) {
    return fromError(err);
  }
}
