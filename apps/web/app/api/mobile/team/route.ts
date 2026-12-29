import type { NextRequest } from 'next/server';
import { POST as inviteTeamMember, PATCH as updateTeamMember } from '@/app/api/team/route';
import { fail, fromError, ok } from '@/lib/api/respond';
import { canAdminister } from '@/lib/auth/permissions';
import { getSession } from '@/lib/auth/session';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { loadTeamMembers } from '@/lib/team/members-load';
import { loadPendingInvites } from '@/lib/team/invitations-load';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!canAdminister(session.role)) return fail('Only managers can manage the team', 403);

    const sb = await createClient();
    const [members, invitations] = await Promise.all([
      loadTeamMembers(sb, session.organizationId),
      loadPendingInvites(sb, session.organizationId),
    ]);
    return ok({ members, invitations });
  } catch (error) {
    return fromError(error);
  }
}

// Like mobile onboarding, delegate mutations to the existing bearer-aware web
// handler so permission checks, guarded RPCs, audit, and email have one owner.
export async function POST(request: NextRequest) {
  try {
    if (!(await getSession())) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    return incompatible ?? (await inviteTeamMember(request));
  } catch (error) {
    return fromError(error);
  }
}

export async function PATCH(request: NextRequest) {
  try {
    if (!(await getSession())) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    return incompatible ?? (await updateTeamMember(request));
  } catch (error) {
    return fromError(error);
  }
}
