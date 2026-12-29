import type { MobileScanCommitReceipt } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';
import { idempotencyKey } from '@/lib/api/idempotency';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { hasCapability } from '@/lib/auth/capabilities';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { captureScanCommitIdentifiers } from '@/lib/inventory/capture-identifiers-load';
import {
  ScanCommitError,
  commitScanCount,
  scanCommitBodySchema,
} from '@/lib/inventory/scan-commit-command';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * Writes a shelf count a person confirmed line by line.
 *
 * This is the ONLY place the native Scan tab writes a count, and it is a write
 * of an assertion a human made, not of what the camera thought: `/scan/analyze`
 * reads the photo and returns provisional lines, the person fixes every count on
 * screen, and this commits the whole confirmation as one transaction or not at
 * all. The vision reading never reaches an authoritative quantity on its own.
 *
 * Replay safety is the RPC's, not this route's — `commit_scan_count` spends the
 * request id in the same transaction as the writes, so a queued retry returns
 * the original receipt instead of counting the shelf twice.
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    if (!MOBILE_SERVER_CAPABILITIES.atomic_scan_commit) {
      return fail('Saving a count is not enabled', 403, 'capability_disabled');
    }

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const body = scanCommitBodySchema.parse(await request.json());
    const client = await createClient();
    if (!(await hasCapability(client, session.userId, 'inventory.adjust'))) {
      return fail('You cannot change counts', 403, 'forbidden');
    }

    // A count is not something we are willing to write twice, so an unnamed
    // request is refused rather than written without replay protection.
    const requestId = idempotencyKey(request);
    if (requestId === null) {
      return fail('A request id is required to save a count', 400, 'request_id_required');
    }

    const receipt: MobileScanCommitReceipt = await commitScanCount(client, {
      roomId: body.room_id,
      lines: body.lines,
      requestId,
    });
    // Silently attach any codes the scan read to the products the person just
    // confirmed (PM-418). Never throws, so a failed capture cannot fail the
    // count; a replayed commit re-plans against what is stored and no-ops.
    await captureScanCommitIdentifiers(client, body.lines);
    return ok(receipt);
  } catch (error) {
    return error instanceof ScanCommitError ? fromRpcError(error) : fromError(error);
  }
}
