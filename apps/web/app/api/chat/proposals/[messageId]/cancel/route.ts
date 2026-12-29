// POST /api/chat/proposals/[messageId]/cancel
//
// Cancels an outstanding proposal by writing a `kind: 'receipt'` row with
// status: 'cancelled'. Unlike /confirm there is no RPC dispatch and no
// capability re-check — cancellation is a strictly non-destructive action
// that any session can perform on their own org's proposals. Idempotent via
// the same JSONB containment scan the confirm route uses.
import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, fromError, ok, failInternal } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireCompatibleMobileApiVersion } from '@/lib/mobile/version';
import type { ChatMessagePayload } from '@/lib/chat/types';

export const dynamic = 'force-dynamic';

const paramsSchema = z.object({ messageId: z.string().uuid() });

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ messageId: string }> },
) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const mobileVersion = requireCompatibleMobileApiVersion(req);
    if (mobileVersion) return mobileVersion;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { messageId } = paramsSchema.parse(await params);
    const supabase = await createClient();

    const { data: msg } = await supabase
      .from('chat_messages')
      .select('id, thread_id, payload')
      .eq('id', messageId)
      .eq('organization_id', session.organizationId)
      .maybeSingle();
    if (!msg) return fail('Proposal not found', 404);

    const row = msg as unknown as { id: string; thread_id: string; payload: ChatMessagePayload };
    const payload = row.payload;
    if (payload?.kind !== 'turn' || !payload.proposal) {
      return fail('No proposal on this message', 400);
    }

    const { data: existing } = await supabase
      .from('chat_messages')
      .select('id')
      .eq('thread_id', row.thread_id)
      .eq('organization_id', session.organizationId)
      .contains('payload', { kind: 'receipt', proposalRef: messageId });
    if ((existing ?? []).length > 0) return fail('Already resolved', 409);

    const { data, error } = await createServiceRoleClient()
      .from('chat_messages')
      .insert({
        thread_id: row.thread_id,
        organization_id: session.organizationId,
        role: 'assistant',
        content: 'Cancelled.',
        payload: { kind: 'receipt', proposalRef: messageId, status: 'cancelled' },
      })
      .select('id, role, content, payload, created_at')
      .single();
    if (error) {
      // 23505 = unique_violation: a confirm/cancel sibling already resolved this
      // proposal (the unique receipt index from migration 0068 fired).
      if ((error as { code?: string }).code === '23505') return fail('Already resolved', 409);
      return failInternal(error);
    }
    return ok(data);
  } catch (err) {
    return fromError(err);
  }
}
