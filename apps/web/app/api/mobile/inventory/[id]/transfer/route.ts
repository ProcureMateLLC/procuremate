import type { NextRequest } from 'next/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { idempotencyKey } from '@/lib/api/idempotency';
import { hasCapability } from '@/lib/auth/capabilities';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import {
  executeInventoryTransfer,
  inventoryTransferBodySchema,
  inventoryTransferItemIdSchema,
  TransferCommandError,
} from '@/lib/inventory/transfer-command';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    if (!MOBILE_SERVER_CAPABILITIES.internal_transfer) {
      return fail('Internal transfers are not enabled', 403, 'capability_disabled');
    }

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const fromItemId = inventoryTransferItemIdSchema.parse((await context.params).id);
    const body = inventoryTransferBodySchema.parse(await request.json());
    const client = await createClient();
    if (!(await hasCapability(client, session.userId, 'inventory.adjust'))) {
      return fail('You cannot move inventory', 403, 'forbidden');
    }

    // Moving stock is not something we are willing to do twice, so the request
    // key is mandatory here rather than best-effort. It used to be optional and
    // backed by `lib/api/idempotency` — a Redis cache that no-ops entirely when
    // Upstash is unconfigured, which meant a retried flush moved the quantity a
    // second time with nothing to notice. Replay protection now lives in the
    // same transaction as the move (`apply_transfer_idempotent`, 20260803210000)
    // and a caller that cannot name its request is refused outright.
    const requestId = idempotencyKey(request);
    if (requestId === null) {
      return fail('A request id is required to move stock', 400, 'request_id_required');
    }

    const receipt = await executeInventoryTransfer(client, {
      fromItemId,
      quantity: body.quantity,
      toRoomId: body.to_location_id,
      requestId,
    });
    return ok(receipt);
  } catch (error) {
    return error instanceof TransferCommandError ? fromRpcError(error) : fromError(error);
  }
}
