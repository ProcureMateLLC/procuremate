import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { ACTION_CATEGORIES } from '@/lib/history/audit';
import { loadMobileAudit } from '@/lib/mobile/audit-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const querySchema = z
  .object({
    category: z
      .string()
      .refine((id) => ACTION_CATEGORIES.some((category) => category.id === id))
      .optional(),
    actor: z.string().trim().min(1).max(320).optional(),
    cursor: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .strict();

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (session.role !== 'owner')
      return fail('Only owners can view the admin audit', 403, 'forbidden');

    const query = querySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
    const sb = await createClient();
    return ok(await loadMobileAudit(sb, session.organizationId, query));
  } catch (error) {
    return fromError(error);
  }
}
