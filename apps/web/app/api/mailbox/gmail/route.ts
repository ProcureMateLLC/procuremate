import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson, PayloadTooLargeError } from '@/lib/api/read-bounded-body';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { beginGmailAuthorization } from '@/lib/mailbox/gmail/oauth';
import { gmailStateStore } from '@/lib/mailbox/gmail/state-store';
import { gmailAvailable, gmailConfig } from '@/lib/mailbox/gmail/config';
import { loadGmailConnections } from '@/lib/mailbox/gmail/source-store';
import { GmailError } from '@/lib/mailbox/gmail/contracts';

export const dynamic = 'force-dynamic';
export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to manage your mailbox.', 401, 'unauthorized');
    if (session.role === 'staff') return fail('Mailbox permission required.', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    return ok(
      {
        available: gmailAvailable(),
        connections: await loadGmailConnections(await createClient()),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return fail('Mailbox settings could not be loaded. Try again.', 503, 'unavailable');
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to connect your mailbox.', 401, 'unauthorized');
    if (session.role === 'staff') return fail('Mailbox permission required.', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const result = await beginGmailAuthorization(
      session,
      gmailConfig(),
      await readBoundedJson(request, 2048),
      gmailStateStore(await createClient(), session),
    );
    const response = ok(
      { authorizationUrl: result.authorizationUrl },
      { headers: { 'Cache-Control': 'no-store' } },
    );
    response.cookies.set(result.cookie);
    return response;
  } catch (error) {
    if (error instanceof PayloadTooLargeError)
      return fail('Mailbox request is too large.', 413, 'body_too_large');
    const code = error instanceof GmailError ? error.code : 'invalid_consent';
    return fail(
      code === 'not_configured'
        ? 'Gmail connection is not available yet. You can upload a file instead.'
        : 'Could not start Gmail authorization. Review your choices and try again.',
      code === 'not_configured' || code === 'unavailable' ? 503 : code === 'forbidden' ? 403 : 422,
      code,
    );
  }
}
