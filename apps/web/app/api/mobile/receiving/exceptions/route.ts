import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { idempotencyKey } from '@/lib/api/idempotency';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
const exceptionSchema = z
  .object({
    recommendationId: z.uuid(),
    kind: z.enum(['partial', 'wrong_item', 'damaged']),
    usableQuantity: z.number().int().min(0).max(100000),
    rejectedQuantity: z.number().int().min(0).max(100000),
    notes: z.string().trim().max(2000),
  })
  .strict();
const resolutionSchema = z
  .object({ id: z.uuid(), note: z.string().trim().min(1).max(2000) })
  .strict();

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const sb = await createClient();
    const { data, error } = await sb
      .from('delivery_exceptions')
      .select(
        'id,kind,expected_quantity,usable_quantity,rejected_quantity,notes,created_at,recommendations(inventory_items(display_name))',
      )
      .eq('organization_id', session.organizationId)
      .is('resolved_at', null)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) return fromRpcError(error);
    return ok(
      (data ?? []).map((row) => ({
        id: row.id,
        kind: row.kind,
        expectedQuantity: row.expected_quantity,
        usableQuantity: row.usable_quantity,
        rejectedQuantity: row.rejected_quantity,
        notes: row.notes,
        createdAt: row.created_at,
        productName: row.recommendations?.inventory_items?.display_name ?? 'Delivery',
      })),
    );
  } catch (error) {
    return fromError(error);
  }
}

async function write(request: NextRequest, resolve: boolean) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!MOBILE_SERVER_CAPABILITIES.atomic_receiving)
      return fail('Safe receiving is unavailable', 403, 'capability_disabled');
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    if (session.role === 'staff') return fail('You cannot manage deliveries', 403, 'forbidden');

    const sb = await createClient();
    if (resolve) {
      const body = resolutionSchema.parse(await request.json());
      const { error } = await sb.rpc('resolve_delivery_exception', {
        p_exception: body.id,
        p_note: body.note,
      });
      return error ? fromRpcError(error) : ok({ resolved: true });
    }
    const body = exceptionSchema.parse(await request.json());
    const requestId = idempotencyKey(request);
    if (!requestId) return fail('A request id is required', 400, 'request_id_required');
    const { data, error } = await sb.rpc('receive_delivery_exception', {
      p_recommendation: body.recommendationId,
      p_kind: body.kind,
      p_usable_quantity: body.usableQuantity,
      p_rejected_quantity: body.rejectedQuantity,
      p_notes: body.notes,
      p_request_id: requestId,
    });
    return error ? fromRpcError(error) : ok(data);
  } catch (error) {
    return fromError(error);
  }
}
export const POST = (request: NextRequest) => write(request, false);
export const PATCH = (request: NextRequest) => write(request, true);
