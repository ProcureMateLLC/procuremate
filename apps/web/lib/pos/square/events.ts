import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { squareId } from './contracts';
import type { squareHintSchema } from './sync-store';
import { checkSquareResult } from './source-store';
import type { SquareConfig } from './connection-contracts';

/** Retain IDs and location only. Payment/card/customer payloads are not stored.
 * Notifications schedule authoritative reads; they do not assert sale totals. */
export function parseSquareEvent(input: unknown) {
  const event = z
    .object({
      merchant_id: squareId,
      event_id: squareId,
      type: z.string(),
      created_at: z.iso.datetime({ offset: true }),
      data: z.object({ id: squareId, type: z.string(), object: z.record(z.string(), z.unknown()) }),
    })
    .parse(input);
  const hints: { locationId: string; hint: z.infer<typeof squareHintSchema> }[] = [];
  let revokedAt: string | null = null;
  if (event.type === 'oauth.authorization.revoked') {
    revokedAt = z
      .object({ revoked_at: z.iso.datetime({ offset: true }) })
      .parse(event.data.object.revocation).revoked_at;
  } else if (event.type === 'inventory.count.updated') {
    const counts = z
      .array(z.object({ catalog_object_id: squareId, location_id: squareId }))
      .max(100)
      .parse(event.data.object.inventory_counts);
    const seen = new Set<string>();
    for (const c of counts) {
      const key = JSON.stringify([c.location_id, c.catalog_object_id]);
      if (seen.has(key)) continue;
      seen.add(key);
      hints.push({
        locationId: c.location_id,
        hint: {
          version: 'square-hint-v1',
          kind: 'count',
          id: c.catalog_object_id,
          locationId: c.location_id,
        },
      });
    }
  } else if (
    [
      'order.created',
      'order.updated',
      'payment.created',
      'payment.updated',
      'refund.created',
      'refund.updated',
    ].includes(event.type)
  ) {
    const kind = event.type.split('.')[0] as 'order' | 'payment' | 'refund';
    const field = kind === 'order' ? event.type.replace('.', '_') : kind;
    const value = z
      .object({ id: squareId.optional(), order_id: squareId.optional(), location_id: squareId })
      .parse(event.data.object[field]);
    const id = kind === 'order' ? value.order_id : value.id;
    if (!id || id !== event.data.id) throw Error('invalid_response');
    hints.push({ locationId: value.location_id, hint: { version: 'square-hint-v1', kind, id } });
  } else return null;
  return {
    merchantId: event.merchant_id,
    eventId: event.event_id,
    createdAt: event.created_at,
    revokedAt,
    hints,
  };
}
export async function acceptSquareEvent(
  client: SupabaseClient<Database>,
  config: Pick<SquareConfig, 'clientId' | 'environment'>,
  input: unknown,
) {
  const event = parseSquareEvent(input);
  if (!event) return { state: 'unsupported' as const };
  const { data, error } = await client.rpc('square_accept_event_v1', {
    p_environment: config.environment,
    p_client_id: config.clientId,
    p_merchant: event.merchantId,
    p_event_id: event.eventId,
    p_created_at: event.createdAt,
    p_hints: event.hints,
    ...(event.revokedAt ? { p_revoked_at: event.revokedAt } : {}),
  });
  checkSquareResult(error);
  return z
    .object({
      state: z.enum(['accepted', 'ignored', 'revoked']),
      accepted: z.number().int().nonnegative().optional(),
    })
    .parse(data);
}
