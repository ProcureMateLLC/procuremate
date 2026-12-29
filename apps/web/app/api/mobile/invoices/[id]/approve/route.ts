import type { NextRequest } from 'next/server';
import { idempotencyKey } from '@/lib/api/idempotency';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import {
  MobileInvoiceApproveError,
  approveInvoiceFromHandheld,
  mobileInvoiceApproveBodySchema,
} from '@/lib/invoices/mobile-approve';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * Approve a recorded invoice from the handheld with the line mapping the
 * person made on the phone. Stocking goes through `stockDelivery` inside the
 * ledger-claimed seam; the role gate matches the file route and the web
 * approve route.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    if (!MOBILE_SERVER_CAPABILITIES.invoice_approval) {
      return fail('Approving an invoice is not enabled', 403, 'capability_disabled');
    }

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    if (session.role === 'staff') return fail('You cannot approve invoices', 403, 'forbidden');

    const { id } = await params;
    if (!isUuid(id)) return fail('Invoice not found', 404, 'not_found');

    const body = mobileInvoiceApproveBodySchema.parse(await request.json());

    // Approving twice would stock the invoice twice, so an unnamed request is refused.
    const requestId = idempotencyKey(request);
    if (requestId === null) {
      return fail('A request id is required to approve an invoice', 400, 'request_id_required');
    }

    const client = await createClient();
    const receipt = await approveInvoiceFromHandheld(client, {
      organizationId: session.organizationId,
      vertical: session.vertical,
      invoiceId: id,
      lines: body.lines,
      requestId,
      userId: session.userId,
    });
    return ok(receipt);
  } catch (error) {
    if (error instanceof MobileInvoiceApproveError) {
      switch (error.kind) {
        case 'not_found':
          return fail('Invoice not found', 404, 'not_found');
        case 'not_pending':
          return fail('This invoice was already decided', 409, 'not_pending');
        case 'conflict':
          return fail(
            'This approval did not finish. Open the invoice to check before trying again.',
            409,
            'conflict',
          );
        default:
          return fromRpcError(error);
      }
    }
    return fromError(error);
  }
}
