import { NextResponse, type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { squareConfig } from '@/lib/pos/square/config';
import { SQUARE_CALLBACK_PATH, SquareConnectionError } from '@/lib/pos/square/connection-contracts';
import { squareAuthorizationStore } from '@/lib/pos/square/source-store';
import { finishSquareAuthorization } from '@/lib/pos/square/oauth';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;
export async function GET(request: NextRequest) {
  const state = request.nextUrl.searchParams.get('state') ?? '',
    valid = /^[A-Za-z0-9_-]{43}$/.test(state);
  let result = 'unavailable';
  try {
    const session = await getSession();
    if (!session || !valid) throw new SquareConnectionError('invalid_state');
    if (
      session.role === 'staff' ||
      (await requireUnlockedWorkspace()) ||
      (await requireRestockAccess())
    )
      throw new SquareConnectionError('forbidden');
    if (await checkRateLimit(rateLimiters.standard, session.userId))
      throw new SquareConnectionError('unavailable');
    const p = request.nextUrl.searchParams;
    await finishSquareAuthorization(
      squareConfig(),
      {
        state,
        code: p.get('code') ?? undefined,
        error: p.get('error') ?? undefined,
      },
      request.cookies.get(`pm-square-${state}`)?.value ?? '',
      squareAuthorizationStore(await createClient(), createServiceRoleClient()),
    );
    result = 'connected';
  } catch (error) {
    if (error instanceof SquareConnectionError) result = error.code;
  }
  // Fixed relative destination. No callback URL, code, token or provider error logging.
  const response = new NextResponse(null, {
    status: 303,
    headers: {
      Location: `/settings/purchasing?square=${result}#square-connection`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
  if (valid)
    response.cookies.set(`pm-square-${state}`, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: request.nextUrl.protocol === 'https:',
      path: SQUARE_CALLBACK_PATH,
      maxAge: 0,
    });
  return response;
}
