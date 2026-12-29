import { getSession } from '@/lib/auth/session';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { getEnv } from '@/lib/env';
import { fail } from '@/lib/api/respond';
import { isWorkspaceLocked } from './check';
import { logger } from '@/lib/logger';

/**
 * Enforce the billing lock on a MUTATING API route. Returns a `402` fail Response
 * when the caller's workspace is locked, or `null` to proceed.
 *
 * Why this exists: the `(app)` layout redirect only guards page navigation — a
 * locked org's still-authenticated client (or curl with the session cookie) can
 * otherwise keep hitting `/api/*` mutations because Next.js route handlers don't run
 * layouts and `middleware.ts` deliberately skips auth on `/api` (PM-243). This is the
 * server-side gate that makes "turn billing on" actually enforce on writes.
 *
 * Contract:
 *  - No-ops entirely when `BILLING_ENFORCEMENT_ENABLED !== 'true'`, so today's prod
 *    (enforcement off) is unchanged and this can be adopted route-by-route safely.
 *  - Returns `null` (proceed) when there is no session — the route's own auth gate
 *    is responsible for the 401; this guard is only about billing state.
 *  - Fails OPEN on a DB read error: a billing gate must never lock out a paying
 *    customer because of a transient blip (it's revenue enforcement, not a security
 *    boundary). The error is logged (Sentry-mirrored) so a persistent failure shows.
 *  - Do NOT apply to routes a locked org must still reach to recover: the Stripe
 *    checkout/portal routes, onboarding, and camera pairing/setup.
 *
 * Usage — call right after the route's own auth/role checks:
 *   const locked = await requireUnlockedWorkspace();
 *   if (locked) return locked;
 */
export async function requireUnlockedWorkspace(): Promise<Response | null> {
  if (getEnv().BILLING_ENFORCEMENT_ENABLED !== 'true') return null;

  const session = await getSession();
  if (!session) return null;

  const sb = createServiceRoleClient();
  const { data: org, error } = await sb
    .from('organizations')
    .select('billing_status, trial_ends_at, has_payment_method')
    .eq('id', session.organizationId)
    .maybeSingle();

  if (error) {
    logger.error('requireUnlockedWorkspace: org read failed (failing open)', {
      organizationId: session.organizationId,
      error: error.message,
    });
    return null;
  }

  if (org && isWorkspaceLocked(org)) {
    return fail('Your workspace is locked — update billing to continue.', 402);
  }
  return null;
}
