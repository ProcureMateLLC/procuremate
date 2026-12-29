import type { NextRequest } from 'next/server';
import { idempotencyKey } from '@/lib/api/idempotency';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { hasCapability } from '@/lib/auth/capabilities';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import {
  MobileItemCreateError,
  createItemsInRoom,
  mobileItemCreateBodySchema,
} from '@/lib/inventory/mobile-item-create';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { mobileInventoryQuerySchema } from '@/lib/mobile/inventory';
import { loadMobileInventory } from '@/lib/mobile/inventory-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const query = mobileInventoryQuerySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const sb = await createClient();
    return ok(await loadMobileInventory(sb, session.organizationId, query));
  } catch (error) {
    return fromError(error);
  }
}

/**
 * Create items in a specific room from the handheld.
 *
 * The creation is `createItemsInRoom` — the same `resolveOrCreateCanonical` +
 * `create_inventory_item` seam the web add uses, so an add means one thing
 * across every surface. What is mobile-specific is the durable request id:
 * the batch is a sequence of writes, not one transaction, and a handheld
 * retries. The `onboarding_capture` flag gates it because this endpoint is
 * what that flag was waiting on — the phone's item capture (onboarding step 6
 * and the Track add flow) lands stock in the room on screen.
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    if (!MOBILE_SERVER_CAPABILITIES.onboarding_capture) {
      return fail('Adding items is not enabled', 403, 'capability_disabled');
    }

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const body = mobileItemCreateBodySchema.parse(await request.json());
    const client = await createClient();
    // Mirrors the RPC's own `inventory.create` gate so a refusal is a clean
    // 403 here rather than a raised exception mid-batch.
    if (!(await hasCapability(client, session.userId, 'inventory.create'))) {
      return fail('You cannot add items', 403, 'forbidden');
    }

    // Creating an item twice doubles its count (the RPC merges + applies the
    // quantity as a delta), so a caller that cannot name its request is
    // refused rather than written without replay protection.
    const requestId = idempotencyKey(request);
    if (requestId === null) {
      return fail('A request id is required to add items', 400, 'request_id_required');
    }

    const receipt = await createItemsInRoom(client, createServiceRoleClient(), {
      organizationId: session.organizationId,
      vertical: session.vertical,
      roomId: body.room_id,
      lines: body.lines,
      requestId,
    });
    return ok(receipt);
  } catch (error) {
    if (error instanceof MobileItemCreateError) {
      // An in-flight claim means a previous attempt did not confirm. Say what
      // to do about it instead of inviting a retry that could double counts.
      return error.kind === 'conflict'
        ? fail(
            'This add did not finish. Check the room before adding the items again.',
            409,
            'conflict',
          )
        : fromRpcError(error);
    }
    return fromError(error);
  }
}
