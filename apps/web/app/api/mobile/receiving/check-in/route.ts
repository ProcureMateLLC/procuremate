import type { NextRequest } from 'next/server';
import { idempotencyKey } from '@/lib/api/idempotency';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import {
  MobileCheckInError,
  checkInDelivery,
  mobileCheckInBodySchema,
} from '@/lib/receiving/mobile-check-in';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * Check a delivery in from the handheld.
 *
 * The stocking is `stockDelivery`, the same engine the web standalone check-in
 * and invoice-approve use, so "received" means one thing across every surface.
 * What is mobile-specific is the durable request id: that engine is a sequence
 * of writes, not one transaction, and a handheld retries.
 *
 * The role gate deliberately mirrors the web check-in (`role === 'staff'` is
 * refused) rather than inventing a second answer to who may receive a delivery.
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    if (!MOBILE_SERVER_CAPABILITIES.atomic_receiving) {
      return fail('Checking a delivery in is not enabled', 403, 'capability_disabled');
    }

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    if (session.role === 'staff') {
      return fail('You cannot check deliveries in', 403, 'forbidden');
    }

    const body = mobileCheckInBodySchema.parse(await request.json());

    // Receiving a pallet twice is a real inventory error, so a caller that
    // cannot name its request is refused rather than written without a key.
    const requestId = idempotencyKey(request);
    if (requestId === null) {
      return fail('A request id is required to check a delivery in', 400, 'request_id_required');
    }

    const client = await createClient();
    const receipt = await checkInDelivery(client, {
      organizationId: session.organizationId,
      vertical: session.vertical,
      lines: body.lines,
      requestId,
    });
    return ok(receipt);
  } catch (error) {
    if (error instanceof MobileCheckInError) {
      // An in-flight claim means a previous attempt did not confirm. Say what to
      // do about it instead of inviting a retry that could stock it twice.
      return error.kind === 'conflict'
        ? fail(
            'This check-in did not finish. Open Receiving to see what arrived before trying again.',
            409,
            'conflict',
          )
        : fromRpcError(error);
    }
    return fromError(error);
  }
}
