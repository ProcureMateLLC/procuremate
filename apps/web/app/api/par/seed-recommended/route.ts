import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { seedRecommendedPars } from '@/lib/par/seed-pars-load';

/**
 * PM-432: seed recommended target levels for every item the facility stocks,
 * from the par engine's coefficient library + the org's onboarding answers
 * (facility type, daily volume). `dryRun: true` returns the plan without
 * writing — the review UI's preview. Managing targets is an admin decision,
 * so staff are read-only here; row writes go through the org-guarded
 * update_inventory_metadata RPC with provenance 'recommended', which never
 * masquerades as an operator-chosen number.
 */
const bodySchema = z.object({ dryRun: z.boolean().optional() }).default({});

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') return fail('Forbidden', 403);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { dryRun } = bodySchema.parse(await req.json().catch(() => ({})));
    const supabase = await createClient();
    const summary = await seedRecommendedPars(supabase, session.organizationId, { dryRun });
    return ok(summary);
  } catch (err) {
    return fromError(err);
  }
}
