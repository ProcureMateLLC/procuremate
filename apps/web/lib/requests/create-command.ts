import { z } from 'zod';
import type { SessionContext } from '@/lib/auth/session';
import { audit } from '@/lib/audit/log';
import { deriveUserName } from '@/components/design/format';
import { logger } from '@/lib/logger';
import { notifyRequestsAsked } from '@/lib/notifications/write';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';

const requestLineSchema = z
  .object({
    productKey: z.string().uuid().nullable().optional(),
    productName: z.string().trim().min(1).max(200).optional(),
    quantity: z.number().int().min(1).max(100_000),
  })
  .strict()
  .refine((line) => Boolean(line.productKey) || Boolean(line.productName), {
    message: 'a request line needs a catalog product or a name',
  });

export const requestCreateBodySchema = z
  .object({
    fromLocationId: z.string().uuid(),
    items: z.array(requestLineSchema).min(1).max(50),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((input, context) => {
    const seen = new Set<string>();
    input.items.forEach((line, index) => {
      const key = line.productKey ?? `name:${line.productName?.trim().toLocaleLowerCase() ?? ''}`;
      if (seen.has(key)) {
        context.addIssue({
          code: 'custom',
          message: 'duplicate request line',
          path: ['items', index],
        });
      }
      seen.add(key);
    });
  });

export type RequestCreateInput = z.infer<typeof requestCreateBodySchema>;

export interface RequestCreateReceipt {
  requested: number;
  skipped: { productKey: string | null; productName?: string; reason: string }[];
  noteSaved?: boolean;
}

export class RequestCreateError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export async function createRequests(
  session: SessionContext,
  input: RequestCreateInput,
  requestId?: string,
): Promise<RequestCreateReceipt> {
  const { fromLocationId, items, note } = input;
  const supabase = await createClient();
  const service = createServiceRoleClient();
  if (requestId) {
    const { data: previous, error } = await service
      .from('mobile_write_commits')
      .select('receipt,committed_by')
      .eq('organization_id', session.organizationId)
      .eq('command', 'request_create')
      .eq('request_id', requestId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (previous) {
      const saved = storedBasketSchema.safeParse(previous.receipt);
      if (!saved.success)
        throw new RequestCreateError(
          'This request is still being confirmed. Try again.',
          409,
          'conflict',
        );
      if (
        previous.committed_by !== session.userId ||
        JSON.stringify(requestCreateBodySchema.parse(saved.data.input)) !== JSON.stringify(input)
      )
        throw new RequestCreateError(
          'This request key belongs to a different basket.',
          409,
          'conflict',
        );
      return publicBasketReceipt(saved.data.result);
    }
  }

  const [meRes, orgRes, locRes] = await Promise.all([
    supabase
      .from('users')
      .select('name, email, home_location_id')
      .eq('id', session.userId)
      .maybeSingle(),
    supabase
      .from('organizations')
      .select('hub_location_id')
      .eq('id', session.organizationId)
      .maybeSingle(),
    supabase
      .from('locations')
      .select('id')
      .eq('id', fromLocationId)
      .eq('organization_id', session.organizationId)
      .maybeSingle(),
  ]);
  if (meRes.error) throw new Error(meRes.error.message);
  if (orgRes.error) throw new Error(orgRes.error.message);
  if (locRes.error) throw new Error(locRes.error.message);
  if (!locRes.data) {
    throw new RequestCreateError(
      'That location is not in your organization',
      404,
      'request_bad_location',
    );
  }

  const hubId = (orgRes.data?.hub_location_id as string | null) ?? null;
  if (hubId && fromLocationId === hubId) {
    throw new RequestCreateError(
      'The hub fulfils requests; it does not ask for stock',
      422,
      'request_hub_source',
    );
  }
  const homeId = (meRes.data?.home_location_id as string | null) ?? null;
  if (homeId && homeId !== fromLocationId) {
    throw new RequestCreateError(
      'You can only request for your own building',
      403,
      'request_out_of_scope',
    );
  }
  const submitter =
    (meRes.data?.name as string | null) ?? deriveUserName(meRes.data?.email ?? session.email);

  let freeformRoomId: string | null = null;
  if (items.some((line) => !line.productKey)) {
    const { data, error } = await supabase
      .from('rooms')
      .select('id')
      .eq('organization_id', session.organizationId)
      .eq('location_id', fromLocationId)
      .eq('qr_enabled', true)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(error.message);
    freeformRoomId = data?.id ?? null;
  }

  const prepared: {
    roomId: string;
    productKey: string | null;
    productName: string;
    quantity: number;
  }[] = [];
  let requested = 0;
  let faults = 0;
  const createdIds: string[] = [];
  const skipped: RequestCreateReceipt['skipped'] = [];
  for (const { productKey, productName, quantity } of items) {
    if (!productKey) {
      if (!freeformRoomId) {
        skipped.push({
          productKey: null,
          productName,
          reason: 'no scannable room in this building',
        });
        continue;
      }
      if (requestId) {
        prepared.push({
          roomId: freeformRoomId,
          productKey: null,
          productName: productName ?? '',
          quantity,
        });
        continue;
      }
      const { data, error } = await service.rpc('room_qr_request_stock', {
        p_org: session.organizationId,
        p_room_id: freeformRoomId,
        p_canonical_item_id: (productKey ?? null)!,
        p_display_name: productName ?? '',
        p_qty: quantity,
        p_submitter: submitter,
      });
      if (error) {
        logger.error('requests: freeform room_qr_request_stock failed', {
          organizationId: session.organizationId,
          error: error.message,
        });
        faults += 1;
        skipped.push({ productKey: null, productName, reason: 'could not be requested' });
        continue;
      }
      requested += 1;
      if (typeof data === 'string') createdIds.push(data);
      continue;
    }

    const { data: shelf, error: shelfError } = await supabase
      .from('inventory_items')
      .select('display_name, room_id, rooms!inner(location_id, qr_enabled)')
      .eq('organization_id', session.organizationId)
      .eq('canonical_item_id', productKey)
      .eq('rooms.location_id', fromLocationId)
      .eq('rooms.qr_enabled', true)
      .is('removed_at', null)
      .order('quantity_on_hand', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (shelfError) {
      logger.error('requests: destination lookup failed', {
        organizationId: session.organizationId,
        error: shelfError.message,
      });
      faults += 1;
      skipped.push({ productKey, productName, reason: 'lookup failed' });
      continue;
    }
    if (!shelf) {
      skipped.push({
        productKey,
        productName,
        reason: 'not stocked in a scannable room here',
      });
      continue;
    }

    if (requestId) {
      prepared.push({
        roomId: shelf.room_id!,
        productKey,
        productName: shelf.display_name,
        quantity,
      });
      continue;
    }
    const { data, error } = await service.rpc('room_qr_request_stock', {
      p_org: session.organizationId,
      p_room_id: shelf.room_id!,
      p_canonical_item_id: productKey,
      p_display_name: shelf.display_name,
      p_qty: quantity,
      p_submitter: submitter,
    });
    if (error) {
      logger.error('requests: room_qr_request_stock failed', {
        organizationId: session.organizationId,
        error: error.message,
      });
      faults += 1;
      skipped.push({ productKey, productName, reason: 'could not be requested' });
      continue;
    }
    requested += 1;
    if (typeof data === 'string') createdIds.push(data);
    else {
      logger.warn('requests: room_qr_request_stock returned no id', {
        organizationId: session.organizationId,
      });
    }
  }

  if (requestId && prepared.length > 0) {
    const { data, error } = await service.rpc('create_request_basket_idempotent', {
      p_organization: session.organizationId,
      p_actor: session.userId,
      p_request_id: requestId,
      p_input: input,
      p_lines: prepared,
      p_skipped: skipped,
    });
    if (error) {
      const prefix = error.message.split(':', 1)[0];
      if (prefix === 'conflict')
        throw new RequestCreateError(error.message.slice(9).trim(), 409, 'conflict');
      if (prefix === 'invalid')
        throw new RequestCreateError(error.message.slice(8).trim(), 422, 'validation_error');
      if (prefix === 'forbidden')
        throw new RequestCreateError(error.message.slice(10).trim(), 403, 'forbidden');
      if (prefix === 'not found')
        throw new RequestCreateError(error.message.slice(10).trim(), 404, 'not_found');
      throw new Error(error.message);
    }
    const parsedReceipt = atomicBasketSchema.safeParse(data);
    if (!parsedReceipt.success) throw new Error('Committed request receipt could not be read');
    const result = parsedReceipt.data;
    if (!result.replayed) {
      try {
        await notifyRequestsAsked(service, result.createdIds);
        await audit(session, 'request_created', {
          target_type: 'stock_request',
          target_id: result.createdIds.join(','),
          metadata: {
            fromLocationId,
            requested: result.requested,
            skipped: result.skipped.length,
            hasNote: Boolean(note),
          },
        });
      } catch (error) {
        logger.error('requests: committed basket follow-up failed', {
          organizationId: session.organizationId,
          error,
        });
      }
    }
    return publicBasketReceipt(result);
  }

  if (requested === 0) {
    if (faults > 0) throw new Error('every request line failed to create');
    throw new RequestCreateError(
      'None of those could be requested for this building',
      422,
      'request_none_created',
    );
  }

  let noteSaved: boolean | undefined = note ? true : undefined;
  if (createdIds.length > 0) {
    const patch: { requested_by: string; note?: string } = { requested_by: session.userId };
    if (note) patch.note = note;
    const { error } = await service
      .from('stock_requests')
      .update(patch)
      .in('id', createdIds)
      .eq('organization_id', session.organizationId);
    if (error) {
      logger.error('requests: finalizing created requests failed', {
        organizationId: session.organizationId,
        error: error.message,
      });
      if (note) noteSaved = false;
    }
  }

  await notifyRequestsAsked(service, createdIds);
  await audit(session, 'request_created', {
    target_type: 'stock_request',
    target_id: createdIds.join(','),
    metadata: { fromLocationId, requested, skipped: skipped.length, hasNote: Boolean(note) },
  });
  return { requested, skipped, noteSaved };
}

const basketReceiptSchema = z.object({
  requested: z.number().int().nonnegative(),
  skipped: z.array(
    z.object({
      productKey: z.string().nullable(),
      productName: z.string().optional(),
      reason: z.string(),
    }),
  ),
  noteSaved: z.boolean().optional(),
  createdIds: z.array(z.uuid()),
});
const atomicBasketSchema = basketReceiptSchema.extend({ replayed: z.boolean() });
const storedBasketSchema = z.object({
  input: requestCreateBodySchema,
  result: basketReceiptSchema,
});
function publicBasketReceipt(result: z.infer<typeof basketReceiptSchema>): RequestCreateReceipt {
  return {
    requested: result.requested,
    skipped: result.skipped,
    ...(result.noteSaved ? { noteSaved: true } : {}),
  };
}
