import { NextResponse, type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { cloverConfig } from '@/lib/pos/clover/config';
import { CLOVER_CALLBACK_PATH, CloverConnectionError } from '@/lib/pos/clover/connection-contracts';
import { cloverAuthorizationStore } from '@/lib/pos/clover/source-store';
import { finishCloverAuthorization } from '@/lib/pos/clover/oauth';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;
export async function GET(request: NextRequest) {
  const state = request.nextUrl.searchParams.get('state') ?? '',
    valid = /^[A-Za-z0-9_-]{43}$/.test(state);
  let result = 'unavailable';
  try {
    const session = await getSession();
    if (!session || !valid) throw new CloverConnectionError('invalid_state');
    if (
      session.role === 'staff' ||
      (await requireUnlockedWorkspace()) ||
      (await requireRestockAccess())
    )
      throw new CloverConnectionError('forbidden');
    if (await checkRateLimit(rateLimiters.standard, session.userId))
      throw new CloverConnectionError('unavailable');
    const p = request.nextUrl.searchParams;
    await finishCloverAuthorization(
      cloverConfig(),
      {
        state,
        code: p.get('code') ?? undefined,
        merchantId: p.get('merchant_id') ?? undefined,
        clientId: p.get('client_id') ?? undefined,
        error: p.get('error') ?? undefined,
      },
      request.cookies.get(`pm-clover-${state}`)?.value ?? '',
      cloverAuthorizationStore(await createClient(), createServiceRoleClient()),
    );
    result = 'connected';
  } catch (error) {
    if (error instanceof CloverConnectionError) result = error.code;
  }
  // Fixed relative destination. No callback URL, code, token or provider error logging.
  const response = new NextResponse(null, {
    status: 303,
    headers: {
      Location: `/settings/purchasing?clover=${result}#clover-connection`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
  if (valid)
    response.cookies.set(`pm-clover-${state}`, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: request.nextUrl.protocol === 'https:',
      path: CLOVER_CALLBACK_PATH,
      maxAge: 0,
    });
  return response;
}
