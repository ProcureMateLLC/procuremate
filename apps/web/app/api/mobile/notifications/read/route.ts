import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { markNotificationsRead } from '@/lib/notifications/mark-read';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).strict();

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { ids } = bodySchema.parse(await request.json());
    const sb = await createClient();
    return ok(
      await markNotificationsRead(sb, {
        organizationId: session.organizationId,
        userId: session.userId,
        ids,
        readAt: new Date().toISOString(),
      }),
    );
  } catch (error) {
    return fromError(error);
  }
}
