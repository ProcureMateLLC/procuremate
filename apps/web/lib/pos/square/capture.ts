import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { recordPosSource } from '../shadow-store';
import {
  normalizeSquareOrder,
  normalizeSquareCount,
  normalizeSquareRefund,
  normalizeSquareReturn,
} from './normalize';
import { squareId, type SquareMapping, type SquareEligibility } from './contracts';
import type { SquareReader } from './read';

const notice = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['order', 'payment', 'refund', 'return']), id: squareId }),
  z.strictObject({ kind: z.literal('count'), id: squareId, locationId: squareId }),
]);
/** Typed P14 post-authentication hints, not an inbound webhook endpoint or queue. */
export async function captureSquareObservation(
  sb: SupabaseClient<Database>,
  reader: SquareReader,
  sourceReceiptId: string,
  hint: z.infer<typeof notice>,
  mappings: readonly SquareMapping[] | ((ids: string[]) => Promise<readonly SquareMapping[]>),
  eligibility: SquareEligibility,
  leaseToken: string,
) {
  const input = notice.parse(hint);
  const source = {
    organizationId: reader.binding.organizationId,
    connectionId: reader.binding.connectionId,
    provider: 'square' as const,
    sourceReceiptId: z.uuid().parse(sourceReceiptId),
  };
  let snapshot;
  const resolve = (ids: string[]) =>
    typeof mappings === 'function' ? mappings(ids) : Promise.resolve(mappings);
  if (input.kind === 'count') {
    const count = await reader.count(input.id, input.locationId);
    if (!count)
      return {
        observationId: null,
        kind: 'maintained_count' as const,
        mode: 'shadow' as const,
        reason: 'count_unknown' as const,
      };
    snapshot = normalizeSquareCount(
      reader.binding,
      count,
      await resolve([count.catalog_object_id]),
      eligibility,
    );
  } else if (input.kind === 'refund')
    snapshot = normalizeSquareRefund(reader.binding, await reader.refund(input.id), eligibility);
  else if (input.kind === 'return') {
    const adjustment = await reader.returnAdjustment(input.id);
    snapshot = normalizeSquareReturn(
      reader.binding,
      adjustment,
      await resolve([adjustment.catalog_object_id]),
      eligibility,
    );
  } else {
    const id = input.kind === 'payment' ? await reader.orderForPayment(input.id) : input.id;
    const order = await reader.order(id);
    snapshot = normalizeSquareOrder(
      reader.binding,
      order,
      await resolve([
        ...new Set(
          (order.line_items ?? []).flatMap((l) =>
            l.catalog_object_id ? [l.catalog_object_id] : [],
          ),
        ),
      ]),
      eligibility,
    );
  }
  return {
    ...(await recordPosSource(sb, source, snapshot, leaseToken)),
    kind: snapshot.kind,
  };
}
