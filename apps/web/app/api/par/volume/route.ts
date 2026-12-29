import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { recordUsageVolume, VolumeCommandError } from '@/lib/par/volume-command';
import { VOLUME_PERIODS } from '@/lib/onboarding/volume';

/**
 * PM-432: the one-number ask. A facility that never gave a daily volume during
 * onboarding is asked for that single number here — never for 55 individual
 * targets. Stores organizations.daily_volume plus the facility type's
 * operation_unit ("residents", "patients per day"…) so the par engine can seed
 * recommended targets.
 *
 * The work is `recordUsageVolume` (lib/par/volume-command), shared with Argus's
 * record-usage-volume action so both surfaces store the same thing. The org id
 * it writes comes from the SESSION, and the role check below runs before the
 * command's service-role write — `organizations` has no self-update RLS policy
 * (same precedent as /api/onboarding/confirm).
 *
 * Accepts either the operator's own unit/period ({ value, noun, period }) or
 * the legacy pre-normalized `{ dailyVolume }` shape some older clients still
 * send.
 */
const bodySchema = z.union([
  z.object({
    value: z.number().positive().max(1_000_000),
    noun: z.string().trim().min(1).max(40),
    period: z.enum([...VOLUME_PERIODS]),
  }),
  /** Legacy: a pre-normalized daily rate with the unit from the facility type. */
  z.object({ dailyVolume: z.number().positive().max(1_000_000) }),
]);

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') return fail('Forbidden', 403);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const parsed = bodySchema.parse(await req.json());
    const supabase = await createClient();
    return ok(await recordUsageVolume(supabase, session.organizationId, parsed));
  } catch (err) {
    if (err instanceof VolumeCommandError) return fail(err.message, err.status);
    return fromError(err);
  }
}
