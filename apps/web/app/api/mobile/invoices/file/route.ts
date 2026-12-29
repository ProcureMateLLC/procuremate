import type { NextRequest } from 'next/server';
import { idempotencyKey } from '@/lib/api/idempotency';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import {
  MobileInvoiceFileError,
  fileInvoice,
  mobileInvoiceFileBodySchema,
} from '@/lib/invoices/mobile-file';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * File an invoice the handheld photographed and read.
 *
 * The extraction itself already happened at `/api/invoices/extract`; this takes
 * what that returned and records it, stocking the lines when every one of them
 * matches a product. Approval stays all-or-nothing, which is the shared engine's
 * rule and not this route's — a partly-matching invoice is recorded and returned
 * with the names that need a person, never half-stocked.
 *
 * The role gate matches the web invoice approve route rather than answering
 * separately for who may approve an invoice.
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    if (!MOBILE_SERVER_CAPABILITIES.invoice_approval) {
      return fail('Filing an invoice is not enabled', 403, 'capability_disabled');
    }

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    if (session.role === 'staff') {
      return fail('You cannot file invoices', 403, 'forbidden');
    }

    const body = mobileInvoiceFileBodySchema.parse(await request.json());

    // Filing the same photographed invoice twice would double the stock it
    // carries, so an unnamed request is refused rather than written.
    const requestId = idempotencyKey(request);
    if (requestId === null) {
      return fail('A request id is required to file an invoice', 400, 'request_id_required');
    }

    const client = await createClient();
    const result = await fileInvoice(client, {
      organizationId: session.organizationId,
      organizationName: session.organizationName,
      userId: session.userId,
      vertical: session.vertical,
      body,
      requestId,
    });
    return ok(result);
  } catch (error) {
    if (error instanceof MobileInvoiceFileError) {
      return error.kind === 'conflict'
        ? fail(
            'This invoice did not finish filing. Open Invoices to check before trying again.',
            409,
            'conflict',
          )
        : fromRpcError(error);
    }
    return fromError(error);
  }
}
