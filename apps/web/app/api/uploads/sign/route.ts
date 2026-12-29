import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { exceedsUploadLimit, tooLargeMessage } from '@/lib/uploads/limits';
import { createDirectUpload } from '@/lib/uploads/server';

export const dynamic = 'force-dynamic';

/**
 * Mint a signed Storage upload URL so a file too large for a function body can go
 * straight to Supabase — see `lib/uploads/limits.ts` for why anything over ~4.5 MB
 * cannot travel through a route handler at all.
 *
 * The storage key is derived server-side from the session's org and user; the
 * client supplies only a filename and MIME (used for the extension), never a
 * path. The returned token is scoped to that single key.
 */

const schema = z.object({
  resource: z.enum(['shelf-photo', 'invoice', 'chat-attachment']),
  file_name: z.string().min(1).max(255),
  mime: z.string().min(1).max(128),
  byte_size: z.number().int().positive().optional(),
});

export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;

    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = schema.parse(await req.json());

    // Refuse to hand out a ticket for a file we'd reject on the way back in, so
    // the user learns it's too big before uploading the bytes, not after.
    if (body.byte_size !== undefined && exceedsUploadLimit(body.byte_size, body.resource)) {
      return fail(tooLargeMessage(body.resource), 413);
    }

    const ticket = await createDirectUpload({
      resource: body.resource,
      orgId: session.organizationId,
      userId: session.userId,
      fileName: body.file_name,
      mime: body.mime,
    });

    return ok(ticket);
  } catch (err) {
    return fromError(err);
  }
}
