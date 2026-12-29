import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { findDuplicateCandidates } from '@/lib/inventory/duplicate-candidates-load';

export const dynamic = 'force-dynamic';

const querySchema = z.object({
  name: z.string().trim().max(200),
  // PM-253: the merge picker wants same-named rows under a different canonical
  // surfaced as targets, unlike the PM-174 add-flow "did you mean?" prompt.
  includeExact: z.enum(['1']).optional(),
});

/**
 * Likely-duplicate existing items for a name a user is about to add (PM-174).
 * Suggest-only — the client prompts "did you mean / merge with existing?"; it
 * never auto-merges. Read-only; reuses the org-scoped search_inventory_fuzzy RPC.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { name, includeExact } = querySchema.parse({
      name: req.nextUrl.searchParams.get('name') ?? '',
      includeExact: req.nextUrl.searchParams.get('includeExact') ?? undefined,
    });
    if (!name) return ok({ candidates: [] });
    const supabase = await createClient();
    const candidates = await findDuplicateCandidates(supabase, session.organizationId, name, {
      keepExactMatches: includeExact === '1',
    });
    return ok({ candidates });
  } catch (e) {
    return fromError(e);
  }
}
