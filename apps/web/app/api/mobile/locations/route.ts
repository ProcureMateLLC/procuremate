import type { NextRequest } from 'next/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { z } from 'zod';
import { idempotencyKey } from '@/lib/api/idempotency';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { manageLocationSchema, manageMobileLocation } from '@/lib/mobile/location-manage';
import { getSession } from '@/lib/auth/session';
import { loadMobileLocations } from '@/lib/mobile/locations-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (session.role === 'staff')
      return fail('Only a manager can change locations', 403, 'forbidden');
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    try {
      const body = manageLocationSchema.parse(await request.json());
      const result = await manageMobileLocation(
        await createClient(),
        body,
        idempotencyKey(request),
      );
      // A moved room's stock counts toward another building now, and no count is
      // written, so the minute sweep cannot see it.
      if (body.action === 'move_room') scheduleLowStockRefresh(session.organizationId);
      return ok(result);
    } catch (error) {
      return error instanceof z.ZodError || error instanceof SyntaxError
        ? fromError(error)
        : error instanceof Error
          ? fromRpcError(error)
          : fromError(error);
    }
  } catch (error) {
    return fromError(error);
  }
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const sb = await createClient();
    return ok(await loadMobileLocations(sb, session.organizationId));
  } catch (error) {
    return fromError(error);
  }
}
