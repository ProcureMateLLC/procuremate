import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
const profileSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();

export async function PATCH(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = profileSchema.parse(await request.json());
    const client = await createClient();
    const { data, error } = await client.rpc('update_own_display_name', { p_name: body.name });
    if (error) return fromRpcError(error);
    return ok(profileSchema.parse({ name: data }));
  } catch (error) {
    return fromError(error);
  }
}
