import 'server-only';
import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { isBillingPlan } from '@/lib/billing/pricing';
import { safeRedirectPath } from '@/lib/url/safe-redirect';
import { hasCurrentLegalConsent } from '@procuremate/shared-types';
import { legalConsentPath } from './legal-consent';
import { readVerifiedUser } from './verified-user';
import { SessionUnavailableError, sessionUnavailablePath } from './session-unavailable';

/**
 * Decide where to send a user once a session has been established — shared by
 * the two auth entry points so the gate can never drift between them:
 *   - /auth/callback  (PKCE `exchangeCodeForSession` — OAuth)
 *   - /auth/confirm   (`verifyOtp` with a token_hash — cross-device reset,
 *     email confirmation, and magic-link, with no code_verifier cookie)
 *
 * A password-recovery handoff (`next === '/auth/reset'`) must always reach the
 * new-password form, even for a user who never finished onboarding (no org yet)
 * — otherwise the org gate below diverts them to /onboarding and the reset
 * silently never happens. Everyone else with no org goes to onboarding; the
 * rest land on `next`.
 */
export async function redirectAfterAuth(
  supabase: SupabaseClient<Database>,
  origin: string,
  next: string,
): Promise<NextResponse> {
  try {
    const user = await readVerifiedUser(supabase);
    if (!user) {
      const login = new URL('/login', origin);
      login.searchParams.set('error', 'Session not established');
      login.searchParams.set('redirect', safeRedirectPath(next, origin));
      return NextResponse.redirect(login);
    }

    if (next === '/auth/reset') {
      return NextResponse.redirect(`${origin}${next}`);
    }

    // No eager, metadata-driven org create here (that was the orphan-org path).
    // A user with no org goes to guided onboarding, which creates the org only
    // on explicit confirmation. Plan metadata carries interest, not access.
    const { data: existing, error } = await supabase
      .from('users')
      .select('organization_id')
      .eq('id', user.id)
      .is('removed_at', null)
      .maybeSingle();
    if (error) throw new SessionUnavailableError(error);
    if (!existing?.organization_id) {
      const target = new URL(safeRedirectPath(next, origin), origin);
      const requestedPlan =
        target.pathname === '/onboarding' ? target.searchParams.get('plan') : null;
      const plan: unknown = isBillingPlan(requestedPlan)
        ? requestedPlan
        : user.user_metadata?.signup_plan;
      const onboarding = isBillingPlan(plan) ? `/onboarding?plan=${plan}` : '/onboarding';
      return NextResponse.redirect(
        `${origin}${hasCurrentLegalConsent(user.user_metadata) ? onboarding : legalConsentPath(onboarding)}`,
      );
    }

    return NextResponse.redirect(
      `${origin}${hasCurrentLegalConsent(user.user_metadata) ? next : legalConsentPath(next)}`,
    );
  } catch (error) {
    if (!(error instanceof SessionUnavailableError)) throw error;
    // The code/OTP has already been consumed. Retry the intended destination,
    // where the saved session is verified again, instead of replaying that code.
    const response = NextResponse.redirect(new URL(sessionUnavailablePath(next, origin), origin));
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  }
}
