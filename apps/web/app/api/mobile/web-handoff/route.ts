import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import {
  mobileContinuePath,
  mobileWebDestination,
  mobileWebDestinationAllowed,
  mobileWebTarget,
  signMobileWebHandoff,
} from '@/lib/mobile/web-handoff';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { getCanonicalOrigin } from '@/lib/url/origin';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    // The capability is the release valve, and this route is what it releases:
    // without the server-side check, flipping the flag off would only hide
    // client buttons while any bearer caller kept minting signed handoff URLs.
    if (!MOBILE_SERVER_CAPABILITIES.web_handoff) {
      return fail('Web handoff is not enabled', 403, 'capability_disabled');
    }

    const destination = mobileWebDestination(request.nextUrl.searchParams.get('destination'));
    if (!destination) return fail('Invalid web destination', 422, 'invalid_destination');
    const resourceId = request.nextUrl.searchParams.get('resourceId');
    if (!mobileWebTarget(destination, resourceId)) {
      return fail('Invalid web destination', 422, 'invalid_destination');
    }
    if (!mobileWebDestinationAllowed(destination, session.role)) {
      return fail('You do not have access to this destination', 403, 'forbidden');
    }

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const token = signMobileWebHandoff({
      userId: session.userId,
      organizationId: session.organizationId,
      destination,
      resourceId,
    });
    return ok({
      url: new URL(mobileContinuePath(token), getCanonicalOrigin(request)).toString(),
    });
  } catch (error) {
    return fromError(error);
  }
}
