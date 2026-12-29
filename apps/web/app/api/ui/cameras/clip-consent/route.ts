import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { PayloadTooLargeError, readBoundedJson } from '@/lib/api/read-bounded-body';
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';

export const dynamic = 'force-dynamic';
const schema = z
  .object({ camera_id: z.string().uuid(), clip_consent_version: z.string().max(64) })
  .strict();

export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role))
      return fail('Only an owner or manager can confirm the camera notice.', 403, 'forbidden');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const body = schema.parse(await readBoundedJson(req, 1024));
    if (body.clip_consent_version !== CAMERA_CLIP_CONSENT_VERSION) {
      return fail(
        'The camera clip notice changed. Reload camera setup, read it, and press Start watching again.',
        409,
        'clip_consent_outdated',
      );
    }
    const sb = await createClient();
    const { error } = await sb.rpc('record_camera_clip_consent', {
      p_camera_id: body.camera_id,
      p_consent_version: body.clip_consent_version,
    });
    if (error) return fromRpcError(error);
    return ok({ camera_id: body.camera_id });
  } catch (error) {
    if (error instanceof PayloadTooLargeError)
      return fail('Request body too large', 413, 'payload_too_large');
    return fromError(error);
  }
}
