import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { buildMobileOnboardingBootstrap } from '@/lib/mobile/bootstrap';
import { loadMobileBootstrap } from '@/lib/mobile/bootstrap-load';
import { loadMobileOnboardingStatus } from '@/lib/mobile/onboarding-status-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { bearerToken, createClient } from '@/lib/supabase/server';
import { readVerifiedUser } from '@/lib/auth/verified-user';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const token = await bearerToken();
    if (!token) return fail('Unauthorized', 401, 'unauthorized');
    const sb = await createClient();
    const user = await readVerifiedUser(sb, token);
    if (!user) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, user.id);
    if (limited) return limited;

    const now = new Date().toISOString();
    const session = await getSession();
    if (session) {
      if (session.userId !== user.id) {
        return fail('Workspace access is unavailable', 403, 'workspace_mismatch');
      }
      return ok(await loadMobileBootstrap(sb, session, now));
    }

    const onboarding = await loadMobileOnboardingStatus(sb, {
      userId: user.id,
      email: user.email ?? '',
    });
    if (onboarding.state === 'ready') {
      return fail('Workspace access is unavailable', 403, 'workspace_mismatch');
    }

    return ok(
      buildMobileOnboardingBootstrap({
        userId: user.id,
        email: user.email ?? '',
        unreadNotifications: 0,
        now,
      }),
    );
  } catch (error) {
    return fromError(error);
  }
}
