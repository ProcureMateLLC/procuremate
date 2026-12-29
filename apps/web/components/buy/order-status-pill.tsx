import { lifecyclePill, type OrderLifecycleStatus } from '@/lib/buy/order-lifecycle';

/**
 * The order lifecycle status chip. Presentational only — tone + label come from
 * the pure `lifecyclePill` helper so it can never drift from the Buy card actions
 * or the Orders sub-filters (PM-266 Phase 2).
 */
export function OrderStatusPill({ status }: { status: OrderLifecycleStatus }) {
  const { className, label } = lifecyclePill(status);
  return <span className={className}>{label}</span>;
}
