import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok, failInternal } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireCompatibleMobileApiVersion } from '@/lib/mobile/version';

// Pin and archive only — there is no rename UI, and threads are archived (not
// deleted) from every client.
const patchSchema = z.object({
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
});

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const mobileVersion = requireCompatibleMobileApiVersion(req);
    if (mobileVersion) return mobileVersion;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;

    const supabase = await createClient();
    const [threadResult, messagesResult] = await Promise.all([
      supabase
        .from('chat_threads')
        .select('id, title, pinned, archived, last_message_preview, last_message_at, created_at')
        .eq('id', id)
        .eq('organization_id', session.organizationId)
        // Author-scoped (20260728012940) — see the note in ../route.ts.
        .eq('created_by', session.userId)
        .maybeSingle(),
      supabase
        .from('chat_messages')
        .select('id, role, content, payload, created_at')
        .eq('thread_id', id)
        .eq('organization_id', session.organizationId)
        .order('created_at', { ascending: true })
        .limit(500),
    ]);
    if (threadResult.error) return failInternal(threadResult.error);
    if (messagesResult.error) return failInternal(messagesResult.error);
    const thread = threadResult.data;
    const messages = messagesResult.data;
    if (!thread) return fail('Not found', 404);
    return ok({ thread, messages: messages ?? [] });
  } catch (error) {
    return fromError(error);
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const mobileVersion = requireCompatibleMobileApiVersion(req);
    if (mobileVersion) return mobileVersion;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;

    const body = patchSchema.parse(await req.json());
    if (Object.keys(body).length === 0) return fail('Nothing to update', 400);

    const supabase = await createClient();
    const { data, error } = await supabase
      .from('chat_threads')
      .update({ ...body, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('organization_id', session.organizationId)
      .eq('created_by', session.userId)
      .select('id, title, pinned, archived')
      .single();
    if (error) return failInternal(error);
    return ok(data);
  } catch (err) {
    return fromError(err);
  }
}
