/**
 * Order lifecycle view-model (PM-266 Phase 2). One source of truth for how a
 * recommendation's lifecycle status renders and what you can do with it, so the
 * status pill and the available actions can never disagree across the Buy card,
 * the Orders tab, the dashboard, and item detail.
 *
 * Lifecycle: Recommended (active) → Approved (accepted) → Purchased →
 * Awaiting receipt → Received → Reconciled. `cancelled` is a deny. Purchase is
 * always a human step — nothing here auto-orders.
 *
 * Pure + Supabase-free so the mapping is unit-tested directly. The lifecycle
 * states beyond `active`/`accepted` landed with the PM-267 migration
 * (`20260630170000_buy_receive_reconcile_lifecycle.sql`); this union is the
 * frozen UI contract.
 */

export type OrderLifecycleStatus =
  | 'active' // Recommended — awaiting a human approve/deny
  | 'accepted' // Approved / committed — awaiting purchase
  | 'purchased' // Marked purchased
  | 'awaiting_receipt' // Ordered, waiting on the delivery
  | 'received' // Arrived
  | 'reconciled' // Arrived and verified against what was ordered
  | 'cancelled'; // Denied

interface LifecyclePill {
  className: string;
  label: string;
}

// The status pill. Urgency is reserved for the states that want a look
// (purchased / awaiting receipt = warn); a healthy arrival is positive; a settled
// or denied order is calm/neutral. `is-aqua` marks the still-open decision.
const PILLS: Record<OrderLifecycleStatus, LifecyclePill> = {
  active: { className: 'pm-pill is-aqua', label: 'Needs approval' },
  accepted: { className: 'pm-pill is-aqua', label: 'Approved' },
  purchased: { className: 'pm-pill is-warn', label: 'Purchased' },
  awaiting_receipt: { className: 'pm-pill is-warn', label: 'Awaiting receipt' },
  received: { className: 'pm-pill is-pos', label: 'Received' },
  reconciled: { className: 'pm-pill', label: 'Reconciled' },
  cancelled: { className: 'pm-pill', label: 'Denied' },
};

export function lifecyclePill(status: OrderLifecycleStatus): LifecyclePill {
  return PILLS[status];
}

// The human actions available at a given status. Never auto-order: `active` must
// be approved or denied by a person; an approved order can be marked purchased;
// everything past that is a read-only state chip.
type LifecycleAction = 'approve' | 'deny' | 'mark-purchased';

export function lifecycleActions(status: OrderLifecycleStatus): LifecycleAction[] {
  if (status === 'active') return ['approve', 'deny'];
  if (status === 'accepted') return ['mark-purchased'];
  return [];
}

// Which Orders-tab sub-filter an order falls under. Everything committed but not
// yet arrived reads as "Awaiting receipt"; `active`/`cancelled` aren't orders.
export type OrderBucket = 'awaiting_receipt' | 'received' | 'reconciled';

export function orderBucket(status: OrderLifecycleStatus): OrderBucket | null {
  switch (status) {
    case 'accepted':
    case 'purchased':
    case 'awaiting_receipt':
      return 'awaiting_receipt';
    case 'received':
      return 'received';
    case 'reconciled':
      return 'reconciled';
    case 'active':
    case 'cancelled':
      return null;
  }
}

export const ORDER_BUCKETS: { id: OrderBucket; label: string }[] = [
  { id: 'awaiting_receipt', label: 'Awaiting receipt' },
  { id: 'received', label: 'Received' },
  { id: 'reconciled', label: 'Reconciled' },
];

/**
 * Every status that *is* an order — i.e. lands in one of the three buckets
 * above. Derived from `orderBucket` rather than hand-listed so the Orders read's
 * status filter can never drift from the sub-tabs it feeds: an order stays
 * visible after it is marked purchased, received, or reconciled.
 */
export const ORDER_STATUSES: OrderLifecycleStatus[] = (
  Object.keys(PILLS) as OrderLifecycleStatus[]
).filter((s) => orderBucket(s) !== null);
