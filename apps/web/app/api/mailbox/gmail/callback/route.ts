import { NextResponse, type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { finishGmailAuthorization } from '@/lib/mailbox/gmail/oauth';
import { gmailConfig } from '@/lib/mailbox/gmail/config';
import { gmailAuthorizationStores } from '@/lib/mailbox/gmail/source-store';
import { GMAIL_CALLBACK_PATH, GmailError } from '@/lib/mailbox/gmail/contracts';

export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  const state = request.nextUrl.searchParams.get('state') ?? '';
  const validState = /^[A-Za-z0-9_-]{43}$/.test(state);
  let result = 'unavailable';
  try {
    const session = await getSession();
    if (!session) throw new GmailError('invalid_state');
    if (session.role === 'staff') throw new GmailError('forbidden');
    if (await checkRateLimit(rateLimiters.standard, session.userId))
      throw new GmailError('unavailable');
    if ((await requireUnlockedWorkspace()) || (await requireRestockAccess()))
      throw new GmailError('forbidden');
    if (!validState) throw new GmailError('invalid_state');
    const { states, sink } = gmailAuthorizationStores(
      await createClient(),
      createServiceRoleClient(),
      session,
    );
    await finishGmailAuthorization(
      session,
      gmailConfig(),
      {
        state,
        code: request.nextUrl.searchParams.get('code') ?? undefined,
        error: request.nextUrl.searchParams.get('error') ?? undefined,
        iss: request.nextUrl.searchParams.get('iss') ?? undefined,
      },
      request.cookies.get(`pm-gmail-${state}`)?.value ?? '',
      states,
      sink,
    );
    result = 'connected';
  } catch (error) {
    if (error instanceof GmailError) result = error.code;
    // Do not log callback URLs, codes, raw errors or provider payloads.
  }
  // A relative, fixed same-origin destination never trusts a Host or returnTo parameter.
  const response = new NextResponse(null, {
    status: 303,
    headers: {
      Location: `/settings/purchasing?mailbox=${result}#gmail-mailbox`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
  if (validState)
    response.cookies.set(`pm-gmail-${state}`, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: request.nextUrl.protocol === 'https:',
      path: GMAIL_CALLBACK_PATH,
      maxAge: 0,
    });
  return response;
}
