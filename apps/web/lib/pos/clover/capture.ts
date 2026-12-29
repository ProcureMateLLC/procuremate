import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { recordPosSource } from '../shadow-store';
import { normalizeCloverCount, normalizeCloverOrder, normalizeCloverRefund } from './normalize';
import type { CloverReader } from './read';
import { cloverId, type CloverEligibility, type CloverMapping } from './contracts';

const notice = z.strictObject({
  kind: z.enum(['order', 'payment', 'refund', 'count']),
  id: cloverId,
  label: z.string().min(1).max(200).optional(),
});
/** P14 invokes after durable/authenticated ingress. No webhook acknowledgment here. */
export async function captureCloverObservation(
  sb: SupabaseClient<Database>,
  reader: CloverReader,
  sourceReceiptId: string,
  hint: z.infer<typeof notice>,
  mappings:
    readonly CloverMapping[] | ((catalogIds: string[]) => Promise<readonly CloverMapping[]>),
  eligibility: CloverEligibility,
  leaseToken: string,
) {
  const input = notice.parse(hint);
  const source = {
    organizationId: reader.binding.organizationId,
    connectionId: reader.binding.connectionId,
    provider: 'clover' as const,
    sourceReceiptId: z.uuid().parse(sourceReceiptId),
  };
  if (input.kind === 'count') {
    const selected = typeof mappings === 'function' ? await mappings([input.id]) : mappings;
    const snapshot = normalizeCloverCount(
      reader.binding,
      await reader.count(input.id),
      selected,
      eligibility,
      input.label,
    );
    return {
      ...(await recordPosSource(sb, source, snapshot, leaseToken)),
      kind: snapshot.kind,
    };
  }
  if (input.kind === 'refund') {
    const refund = await reader.refund(input.id);
    // A standalone refund may not carry currency; preserve unknown instead of
    // assuming the merchant's current currency or a physical-return quantity.
    const currency = refund.orderRef
      ? ((await reader.order(refund.orderRef.id)).order.currency ?? null)
      : null;
    const snapshot = normalizeCloverRefund(refund, currency, eligibility);
    return {
      ...(await recordPosSource(sb, source, snapshot, leaseToken)),
      kind: snapshot.kind,
    };
  }
  const orderId = input.kind === 'payment' ? await reader.orderForPayment(input.id) : input.id;
  const { order, lines } = await reader.order(orderId);
  const selected =
    typeof mappings === 'function'
      ? await mappings([...new Set(lines.flatMap((line) => (line.item ? [line.item.id] : [])))])
      : mappings;
  const snapshot = normalizeCloverOrder(reader.binding, order, lines, selected, eligibility);
  return {
    ...(await recordPosSource(sb, source, snapshot, leaseToken)),
    kind: snapshot.kind,
  };
}
