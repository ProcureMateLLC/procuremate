import { z } from 'zod';
import type { ProductRoomRecord } from './reorder-engine';

const instant = z.iso.datetime({ offset: true });
export const stockAuthoritySnapshotSchema = z.strictObject({
  id: z.uuid(),
  organization_id: z.uuid(),
  product_id: z.uuid(),
  room_id: z.uuid(),
  connection_id: z.uuid(),
  mode: z.enum(['movement_derived', 'upstream_count_reconciled']),
  state: z.enum(['shadow', 'live', 'paused']),
  unit: z.string().min(1),
  mapping_version: z.uuid(),
  revision: z.number().int().positive().safe(),
  anchor_at: instant.nullable(),
  anchor_quantity: z.number().int().nonnegative().nullable(),
  anchor_evidence: z.uuid().nullable(),
  quantity: z.number().int().nonnegative(),
  connection_status: z.enum([
    'pending',
    'active',
    'paused',
    'needs_reauth',
    'revocation_pending',
    'disconnected',
  ]),
  last_success_at: instant.nullable(),
  last_error_code: z.string().nullable(),
  mapping_current: z.boolean(),
  source_authorized: z.boolean(),
  has_pending: z.boolean(),
  has_review: z.boolean(),
});
export type StockAuthoritySnapshot = z.infer<typeof stockAuthoritySnapshotSchema>;
export type StockAuthoritySnapshots = Map<string, StockAuthoritySnapshot>;

/** Current stock only. A source processing time never certifies complete demand history. */
export function qualifyStockAuthority(
  records: ProductRoomRecord[],
  snapshots: StockAuthoritySnapshots | null,
  asOf: string,
) {
  const now = Date.parse(asOf);
  if (!Number.isFinite(now)) throw new Error('Stock authority requires a valid asOf');
  const items = records.flatMap((record) => {
    const row = snapshots?.get(record.itemId);
    if (!row) return [];
    const reasons: string[] = [];
    if (
      row.id !== record.itemId ||
      row.product_id !== record.productKey ||
      row.room_id !== record.roomId
    )
      reasons.push('stock_scope_changed');
    if (row.quantity !== record.onhand) reasons.push('stock_changed_during_read');
    if (row.state !== 'live') reasons.push('authority_' + row.state);
    if (row.connection_status !== 'active') reasons.push('source_' + row.connection_status);
    if (!row.source_authorized) reasons.push('source_restricted');
    if (!row.mapping_current) reasons.push('mapping_changed');
    if (
      !row.anchor_at ||
      !row.anchor_evidence ||
      row.anchor_quantity === null ||
      Date.parse(row.anchor_at) > now
    )
      reasons.push('count_anchor_unknown');
    if (!row.last_success_at || Date.parse(row.last_success_at) > now) reasons.push('missing_sync');
    if (row.last_error_code) reasons.push('source_error');
    if (row.has_pending) reasons.push('source_processing');
    if (row.has_review) reasons.push('source_review');
    return [{ ...row, reasons, needsVerification: reasons.length > 0 }];
  });
  const needsVerification = snapshots === null || items.some((r) => r.needsVerification);
  const status =
    snapshots === null
      ? ('unavailable' as const)
      : items.length === 0
        ? ('not_managed' as const)
        : needsVerification || items.length !== records.length
          ? ('partial' as const)
          : ('available' as const);
  return {
    status,
    needsVerification,
    items,
    // Conservative across all managed pools. No implied coverage for unmanaged pools.
    sourceSync:
      status === 'available'
        ? (items.map((r) => r.last_success_at!).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ??
          null)
        : null,
  };
}
