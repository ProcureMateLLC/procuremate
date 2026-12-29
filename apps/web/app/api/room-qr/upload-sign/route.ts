import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { readGuestGrant } from '@/lib/room-qr/guest-auth';
import { exceedsUploadLimit, tooLargeMessage } from '@/lib/uploads/limits';
import { createDirectUpload } from '@/lib/uploads/server';

export const dynamic = 'force-dynamic';

/**
 * Guest (no-login) twin of POST /api/uploads/sign. The org comes from the room-QR
 * grant cookie, never from the request body, so a guest can only ever be handed a
 * ticket inside their own room's org.
 *
 * A guest has no `auth.uid()`, so shelf photos are keyed under `{org}/guest/...`,
 * matching `archiveGuestScanImage`. Chat attachments are deliberately not
 * available here — a guest has no chat.
 */

const schema = z.object({
  resource: z.enum(['shelf-photo', 'invoice']),
  file_name: z.string().min(1).max(255),
  mime: z.string().min(1).max(128),
  byte_size: z.number().int().positive().optional(),
});

export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;

  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');

  const limited = await checkRateLimit(rateLimiters.standard, `roomqr:sign:${grant.roomId}`);
  if (limited) return limited;

  try {
    const body = schema.parse(await req.json());

    if (body.byte_size !== undefined && exceedsUploadLimit(body.byte_size, body.resource)) {
      return fail(tooLargeMessage(body.resource), 413);
    }

    const ticket = await createDirectUpload({
      resource: body.resource,
      orgId: grant.orgId,
      userId: 'guest',
      fileName: body.file_name,
      mime: body.mime,
    });

    return ok(ticket);
  } catch (err) {
    return fromError(err);
  }
}
