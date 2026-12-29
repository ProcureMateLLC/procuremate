import type { StockAuthoritySnapshot } from '@/lib/inventory/stock-authority-snapshot';
import { CABLE_RECORD } from './item-intelligence';
import { SPEND_ORG } from './spend-metrics';

export function stockAuthorityFixture(
  overrides: Partial<StockAuthoritySnapshot> = {},
): StockAuthoritySnapshot {
  return {
    id: CABLE_RECORD.itemId,
    organization_id: SPEND_ORG,
    product_id: CABLE_RECORD.productKey,
    room_id: CABLE_RECORD.roomId,
    connection_id: '10000000-0000-4000-8000-000000000005',
    mapping_version: '10000000-0000-4000-8000-000000000006',
    anchor_evidence: '10000000-0000-4000-8000-000000000007',
    mode: 'movement_derived',
    state: 'live',
    unit: 'each',
    revision: 1,
    anchor_at: '2026-10-20T00:00:00Z',
    anchor_quantity: 30,
    quantity: 20,
    connection_status: 'active',
    last_success_at: '2026-10-25T11:00:00Z',
    last_error_code: null,
    mapping_current: true,
    source_authorized: true,
    has_pending: false,
    has_review: false,
    ...overrides,
  };
}
