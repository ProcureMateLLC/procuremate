import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { getEnv } from '@/lib/env';
import { fail, failInternal, ok, fromError } from '@/lib/api/respond';
import { EVIDENCE_URL_TTL_SECONDS } from '@/lib/storage/signed-url';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

interface ThumbnailRow {
  thumbnail_path: string | null;
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!z.string().uuid().safeParse(id).success) {
      return fail('Detection not found', 404, 'not_found');
    }

    const supabase = await createClient();
    // The cookie-bound client keeps this user-facing read behind inference_results
    // RLS. The cast is temporary until the migration's generated types land; it
    // does not bypass RLS or widen the selected row.
    const { data, error } = (await supabase
      .from('inference_results')
      .select('thumbnail_path')
      .eq('id', id)
      .eq('organization_id', session.organizationId)
      .maybeSingle()) as unknown as {
      data: ThumbnailRow | null;
      error: { message?: string } | null;
    };
    if (error) return failInternal(error);
    if (!data?.thumbnail_path) return fail('Detection image not found', 404, 'not_found');

    const bucket = getEnv().SUPABASE_STORAGE_BUCKET;
    const { data: signed, error: signError } = await supabase.storage
      .from(bucket)
      .createSignedUrl(data.thumbnail_path, EVIDENCE_URL_TTL_SECONDS);
    if (signError) return failInternal(signError);
    if (!signed?.signedUrl) return fail('Detection image unavailable', 503, 'image_unavailable');
    return ok({ url: signed.signedUrl });
  } catch (error) {
    return fromError(error);
  }
}
