// Standalone delivery check-in — the "describe what arrived" path. Stocks the
// listed items into the org's Receiving room (via the shared stockDelivery
// engine) and reconciles any matched awaiting-receipt order. Unlike the invoice
// path there is no invoice: proof is 'user_confirmed'. The invoice/OCR flow is a
// separate, user-chosen branch (?add=1&mode=invoice).
import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, isRpcUserError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { stockDelivery } from '@/lib/receiving/stock-delivery-load';
import type { DeliveryLine } from '@/lib/receiving/stock-delivery';

export const dynamic = 'force-dynamic';

const lineSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('existing'),
    recommendation_id: z.string().uuid().optional(),
    inventory_item_id: z.string().uuid(),
    quantity: z.number().int().positive(),
    unit_price: z.number().nonnegative().nullable().optional(),
  }),
  z.object({
    mode: z.literal('new'),
    recommendation_id: z.string().uuid().optional(),
    canonical_item_id: z.string().uuid().nullable().optional(),
    display_name: z.string().min(1),
    zone_id: z.string().uuid().nullable().optional(),
    quantity: z.number().int().positive(),
    unit_price: z.number().nonnegative().nullable().optional(),
  }),
]);

const bodySchema = z.object({ lines: z.array(lineSchema).min(1) });

export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    if (session.role === 'staff') return fail('Forbidden', 403);

    const body = bodySchema.parse(await req.json());
    const supabase = await createClient();

    const lines: DeliveryLine[] = body.lines.map((l) =>
      l.mode === 'existing'
        ? {
            mode: 'existing',
            ...(l.recommendation_id ? { recommendation_id: l.recommendation_id } : {}),
            inventory_item_id: l.inventory_item_id,
            quantity: l.quantity,
            unit_price: l.unit_price ?? null,
          }
        : {
            mode: 'new',
            ...(l.recommendation_id ? { recommendation_id: l.recommendation_id } : {}),
            canonical_item_id: l.canonical_item_id ?? null,
            display_name: l.display_name,
            zone_id: l.zone_id ?? null,
            quantity: l.quantity,
            unit_price: l.unit_price ?? null,
          },
    );

    const result = await stockDelivery(supabase, {
      organizationId: session.organizationId,
      vertical: session.vertical,
      lines,
      proof: { kind: 'user_confirmed', ref_id: null },
      invoiceId: null,
      stageAllInReceiving: true,
    });
    if (result.unmatched.length > 0) {
      return ok({ unmatched: result.unmatched, lines_applied: 0 }, { status: 400 });
    }
    return ok({ lines_applied: result.linesApplied, received_matched: result.receivedMatched });
  } catch (err) {
    if (err instanceof Error && isRpcUserError(err.message)) return fromRpcError(err);
    return fromError(err);
  }
}
