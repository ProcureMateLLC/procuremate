import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok, failInternal } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireCompatibleMobileApiVersion } from '@/lib/mobile/version';

const createSchema = z.object({
  title: z.string().min(1).max(200).optional(),
});

export async function GET(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const mobileVersion = requireCompatibleMobileApiVersion(req);
    if (mobileVersion) return mobileVersion;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const supabase = await createClient();
    const { data, error } = await supabase
      .from('chat_threads')
      .select('id, title, pinned, archived, last_message_preview, last_message_at, created_at')
      .eq('organization_id', session.organizationId)
      // Conversations are private to their author (20260728012940). RLS enforces
      // this, but the API states it too so the two can't silently disagree — and
      // so a future policy change can't quietly widen this list.
      .eq('created_by', session.userId)
      .eq('archived', false)
      .order('pinned', { ascending: false })
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) return failInternal(error);
    return ok(data);
  } catch (error) {
    return fromError(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const mobileVersion = requireCompatibleMobileApiVersion(req);
    if (mobileVersion) return mobileVersion;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = createSchema.parse(await req.json().catch(() => ({})));
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('chat_threads')
      .insert({
        organization_id: session.organizationId,
        created_by: session.userId,
        title: body.title ?? 'New conversation',
      })
      .select('id, title, pinned, archived, last_message_preview, last_message_at, created_at')
      .single();
    if (error) return failInternal(error);
    return ok(data, { status: 201 });
  } catch (err) {
    return fromError(err);
  }
}
