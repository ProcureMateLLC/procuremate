import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson, PayloadTooLargeError } from '@/lib/api/read-bounded-body';
import { fail, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { getEnv } from '@/lib/env';
import { stockRequestSchema } from '@/lib/inventory/stock-authority';
import {
  loadStockAuthorityControls,
  saveStockAuthority,
  StockAuthorityError,
} from '@/lib/inventory/stock-authority-load';

export const dynamic = 'force-dynamic';
async function run(request: NextRequest, write: boolean) {
  try {
    const session = await getSession();
    if (!session) return fail('Sign in to reconcile stock.', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Stock authority permission required.', 403, 'capability');
    if (write) {
      const csrf = assertSameOrigin(request);
      if (csrf) return csrf;
    }
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const sb = await createClient(),
      available = getEnv().POS_STOCK_ACTIVATION_ENABLED === 'true';
    if (!write)
      return ok(
        await loadStockAuthorityControls(
          sb,
          available,
          request.nextUrl.searchParams.get('after') ?? undefined,
        ),
        { headers: { 'Cache-Control': 'no-store' } },
      );
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const input = stockRequestSchema.parse(await readBoundedJson(request, 8192));
    if (
      (input.operation === 'receive' ||
        (input.operation === 'control' && !['shadow', 'pause'].includes(input.input.action))) &&
      !available
    )
      return fail(
        'Stock activation requires provider verification and separate rollout authorization.',
        503,
        'not_configured',
      );
    return ok(await saveStockAuthority(sb, input), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof PayloadTooLargeError)
      return fail('Stock request is too large.', 413, 'body_too_large');
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return fail('Check the exact product, units and count evidence.', 422, 'invalid');
    if (error instanceof StockAuthorityError) {
      if (error.code === '42501')
        return fail('Stock authority permission required.', 403, 'capability');
      if (error.code === '23505') return fail(error.message, 409, 'conflict');
      if (error.code === '22023') return fail(error.message, 422, 'invalid');
    }
    return fail(
      'Stock reconciliation could not be confirmed. Retry the same request before making another change.',
      503,
      'unavailable',
    );
  }
}
export function GET(request: NextRequest) {
  return run(request, false);
}
export function POST(request: NextRequest) {
  return run(request, true);
}
