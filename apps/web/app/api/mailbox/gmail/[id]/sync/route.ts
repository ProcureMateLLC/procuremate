import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson, PayloadTooLargeError } from '@/lib/api/read-bounded-body';
import { fail, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { gmailCaptureAvailable, gmailConfig } from '@/lib/mailbox/gmail/config';
import {
  loadGmailSyncProgress,
  runGmailSource,
  requestGmailPoll,
} from '@/lib/mailbox/gmail/sync-store';
import { SourceProcessingError } from '@/lib/sources/processing';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;
interface Context {
  params: Promise<{ id: string }>;
}
async function run(request: NextRequest, context: Context, write: boolean) {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to manage your mailbox.', 401, 'unauthorized');
    if (session.role === 'staff') return fail('Mailbox permission required.', 403, 'capability');
    if (write) {
      const csrf = assertSameOrigin(request);
      if (csrf) return csrf;
    }
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const id = z.uuid().parse((await context.params).id),
      sb = await createClient();
    // Actual SQL resolves the tenant and capability before any privileged operation.
    const progress = await loadGmailSyncProgress(sb, id);
    const available = gmailCaptureAvailable();
    if (!write) return ok({ available, progress }, { headers: { 'Cache-Control': 'no-store' } });
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    z.strictObject({ action: z.literal('check') }).parse(await readBoundedJson(request, 256));
    if (!available) return fail('Mailbox capture is not active yet.', 503, 'not_configured');
    await requestGmailPoll(sb, id);
    const result = await runGmailSource(createServiceRoleClient(), id, gmailConfig());
    return ok(
      { available, progress: await loadGmailSyncProgress(sb, id), result },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof PayloadTooLargeError)
      return fail('Mailbox request is too large.', 413, 'body_too_large');
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return fail('Invalid mailbox request.', 422, 'invalid');
    if (error instanceof SourceProcessingError && error.code === 'forbidden')
      return fail('Mailbox permission required.', 403, 'capability');
    if (error instanceof SourceProcessingError && error.code === 'conflict')
      return fail('Mailbox changed. Reload its status.', 409, 'conflict');
    return fail(
      'Selected mail could not be checked. Reload the status before retrying.',
      503,
      'unavailable',
    );
  }
}
export function GET(request: NextRequest, context: Context) {
  return run(request, context, false);
}
export function POST(request: NextRequest, context: Context) {
  return run(request, context, true);
}
