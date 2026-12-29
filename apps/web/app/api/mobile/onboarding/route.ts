import type { NextRequest } from 'next/server';
import { POST as confirmWebOnboarding } from '@/app/api/onboarding/confirm/route';
import { fail, fromError, ok } from '@/lib/api/respond';
import { FACILITY_TYPES } from '@/lib/onboarding/facility-types';
import { parConfigFor } from '@/lib/par/coefficients';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { loadMobileOnboardingStatus } from '@/lib/mobile/onboarding-status-load';
import { bearerToken, createClient } from '@/lib/supabase/server';
import { readVerifiedUser } from '@/lib/auth/verified-user';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const authentication = await authenticateMobileUser();
    if (authentication === null) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, authentication.user.id);
    if (limited) return limited;

    return ok({
      // Fields listed one by one, never spread: installed phones parse this
      // with a `.strict()` schema, so a web-only option (the rooms step's
      // `areaNoun`, `defaultArea`) leaking in would fail their onboarding.
      facilityTypes: FACILITY_TYPES.map((facilityType) => {
        const activity = parConfigFor(facilityType.id);
        return {
          id: facilityType.id,
          label: facilityType.label,
          vertical: facilityType.vertical,
          locationSuggestions: facilityType.locationSuggestions,
          activityPrompt: activity?.activityPrompt ?? null,
          activityUnit: activity?.activityUnit ?? null,
        };
      }),
    });
  } catch (error) {
    return fromError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const authentication = await authenticateMobileUser();
    if (authentication === null) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    // Throttle BEFORE the status read: the already-onboarded retry path
    // returns from that read, and without a limiter here it was the one
    // mobile write path an authenticated caller could hammer unthrottled
    // (the fresh-commit path only picks a limiter up inside the delegated
    // web confirm route).
    const limited = await checkRateLimit(rateLimiters.standard, authentication.user.id);
    if (limited) return limited;

    const status = await loadMobileOnboardingStatus(authentication.client, {
      userId: authentication.user.id,
      email: authentication.user.email,
    });
    if (status.state === 'ready') {
      // The atomic RPC may have committed even when the phone missed its response.
      // Treat that retry as success, while never allowing an affiliated user to
      // re-enter onboarding and add more rooms through this route. `failedBuildings`
      // and `createdRooms` are always included (empty here) so this shape never
      // drifts from the fresh commit's response below — a caller reading these
      // fields should never have to branch on whether it's a retry or a fresh
      // confirm.
      return ok({ organizationId: status.organizationId, failedBuildings: [], createdRooms: [] });
    }

    // The established handler owns validation, facility mapping, RLS-bound RPC,
    // post-create seeding, and the standard envelope. Keeping one confirmation
    // seam prevents native and web onboarding from drifting.
    return await withPhoneRoomFields(await confirmWebOnboarding(request));
  } catch (error) {
    return fromError(error);
  }
}

/**
 * The web confirm response labels each created room with its building for the
 * web item step. The phone's payload stays exactly `{ id, name }` per room:
 * installed builds are never sent a field they don't know (CLAUDE.md, PM-537).
 * Anything other than a successful confirm passes through untouched.
 */
async function withPhoneRoomFields(response: Response): Promise<Response> {
  if (!response.ok) return response;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as {
    ok?: boolean;
    data?: Record<string, unknown> & { createdRooms?: unknown };
  } | null;
  if (!body?.ok || !body.data || !Array.isArray(body.data.createdRooms)) return response;
  const rooms = body.data.createdRooms as { id: string; name: string }[];
  return ok({ ...body.data, createdRooms: rooms.map(({ id, name }) => ({ id, name })) });
}

async function authenticateMobileUser() {
  const token = await bearerToken();
  if (token === null) return null;
  const client = await createClient();
  const user = await readVerifiedUser(client, token);
  return user === null
    ? null
    : {
        client,
        user: { id: user.id, email: user.email ?? '' },
      };
}
