import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson, PayloadTooLargeError } from '@/lib/api/read-bounded-body';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { controlSource, SourceProcessingError } from '@/lib/sources/processing';
import { GmailError } from '@/lib/mailbox/gmail/contracts';
import { gmailConfig } from '@/lib/mailbox/gmail/config';
import { disconnectGmail } from '@/lib/mailbox/gmail/lifecycle';
import { gmailSourceLifecycle, loadGmailConnections } from '@/lib/mailbox/gmail/source-store';

export const dynamic = 'force-dynamic';
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to manage your mailbox.', 401, 'unauthorized');
    if (session.role === 'staff') return fail('Mailbox permission required.', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const id = z.uuid().parse((await context.params).id);
    const { action } = z
      .strictObject({ action: z.enum(['disconnect', 'pause', 'resume']) })
      .parse(await readBoundedJson(request, 1024));
    const sb = await createClient();
    const connection = (await loadGmailConnections(sb)).find((c) => c.connectionId === id);
    if (connection?.organizationId !== session.organizationId)
      return fail('Mailbox unavailable.', 404, 'not_found');
    if (action === 'resume') {
      const locked = await requireUnlockedWorkspace();
      if (locked) return locked;
      const gated = await requireRestockAccess();
      if (gated) return gated;
    }
    // Local stop is always available, including when provider configuration is unavailable.
    if (action === 'disconnect') {
      await controlSource(sb, id, { action });
      const stopped = (await loadGmailConnections(sb)).find((c) => c.connectionId === id);
      if (stopped?.status === 'disconnected') return ok({ status: 'disconnected' });
      try {
        return ok(
          await disconnectGmail(
            session,
            connection,
            gmailConfig(),
            gmailSourceLifecycle(createServiceRoleClient(), sb),
          ),
        );
      } catch {
        return ok({ status: 'disconnected_revoke_pending' });
      }
    }
    await controlSource(sb, id, { action });
    const current = (await loadGmailConnections(sb)).find((c) => c.connectionId === id);
    if (!current) return fail('Mailbox unavailable.', 404, 'not_found');
    return ok({ status: current.status });
  } catch (error) {
    if (error instanceof PayloadTooLargeError)
      return fail('Mailbox request is too large.', 413, 'body_too_large');
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return fail('Invalid mailbox action.', 422, 'invalid');
    if (
      (error instanceof SourceProcessingError || error instanceof GmailError) &&
      error.code === 'forbidden'
    )
      return fail('Mailbox permission required.', 403, 'capability');
    if (error instanceof SourceProcessingError && error.code === 'conflict')
      return fail('Mailbox changed. Reload settings.', 409, 'conflict');
    return fail('Mailbox settings could not be changed. Reload and try again.', 503, 'unavailable');
  }
}
