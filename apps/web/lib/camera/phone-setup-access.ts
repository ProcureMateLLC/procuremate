import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { fail, fromError } from '@/lib/api/respond';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { getEnv } from '@/lib/env';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { isPhoneSetupAvailable } from './phone-setup';

/** New route family; existing strict phone payloads/capabilities are unchanged. */
export async function requirePhoneSetupAccess(request: NextRequest) {
  const session = await getSession();
  if (!session) return fail('Unauthorized', 401, 'unauthorized');
  const incompatible = requireMobileApiVersion(request);
  if (incompatible) return incompatible;
  if (!canAdminister(session.role))
    return fail('Only a manager can set up cameras.', 403, 'forbidden');
  const limited = await checkRateLimit(rateLimiters.standard, session.userId);
  if (limited) return limited;
  const locked = await requireUnlockedWorkspace();
  if (locked) return locked;
  if (!isPhoneSetupAvailable(session.organizationId, getEnv())) {
    return fail(
      'Phone setup is not available yet. Connect the camera in ProcureMate on the facility computer.',
      503,
      'phone_setup_unavailable',
    );
  }
  try {
    // This client carries the user's JWT. Private setup functions enforce the
    // current tenant/role; user routes never get a service-role database client.
    const supabase = await createClient();
    const access = await loadCameraPlanAccess(supabase, session.organizationId);
    if (!access.allowed) return fail(access.message, 403, 'camera_plan_required');
    return { session, supabase };
  } catch (error) {
    return fromError(error);
  }
}
