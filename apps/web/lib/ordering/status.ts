import type { ProviderOrderStatus } from './provider';

/**
 * Translates provider vocabulary into ours, so a provider renaming a state
 * never leaks into the schema or the UI.
 *
 * The critical rule encoded here: `order.delivered` advances NOTHING. Counts
 * move only on the human Receiving check-in ("counts are provisional until
 * reviewed"). A carrier scan is not proof that stock reached a shelf.
 */

export type RetailerOrderStatus = 'pending' | 'placing' | 'placed' | 'failed' | 'cancelled';

/** A stored refusal code proves absence, except an unresolved duplicate-key replay. */
export function hasDefinitiveOrderError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && code.length > 0 && code !== 'already_exists_unresolvable';
}

/**
 * Zinc's order failures that mean the store would not let us sign in to the
 * connected account (its `error_type` codes, plus v1's `invalid_login`). The fix
 * is the person's: sign in to the store again in Settings › Purchasing, since a
 * connection's `status` is never moved to `needs_reauth` by anything. A session
 * that expired mid-checkout is not here: trying again can work.
 */
const STORE_SIGN_IN_FAILURES: ReadonlySet<string> = new Set([
  'login_failed',
  'account_locked',
  'account_verification_required',
  'invalid_login',
]);

export function isStoreSignInFailure(code: string | null | undefined): boolean {
  return typeof code === 'string' && STORE_SIGN_IN_FAILURES.has(code);
}

export function canRetryOrder(order: {
  status: RetailerOrderStatus;
  providerOrderId: string | null;
  error?: unknown;
}): boolean {
  return (
    (order.status === 'failed' || order.status === 'cancelled') &&
    (order.providerOrderId !== null ||
      (order.status === 'failed' && hasDefinitiveOrderError(order.error)))
  );
}

export type ZincEventName =
  | 'order.started'
  | 'order.placed'
  | 'order.failed'
  | 'order.tracking_received'
  | 'order.delivered'
  | 'order.cancelled';

/** What should happen to the linked recommendations for a given event. */
export type RecLifecycleTarget = 'purchased' | 'awaiting_receipt' | 'revert' | null;

export function mapProviderStatus(s: ProviderOrderStatus): RetailerOrderStatus {
  switch (s) {
    case 'pending':
      return 'pending';
    case 'in_progress':
      return 'placing';
    case 'order_placed':
      return 'placed';
    case 'order_failed':
      return 'failed';
    case 'cancelled':
    case 'cancelled_by_retailer':
      return 'cancelled';
    default: {
      const exhaustive: never = s;
      return exhaustive;
    }
  }
}

export function recTargetForEvent(event: ZincEventName): RecLifecycleTarget {
  switch (event) {
    case 'order.placed':
      return 'purchased';
    case 'order.tracking_received':
      return 'awaiting_receipt';
    case 'order.failed':
    case 'order.cancelled':
      return 'revert';
    case 'order.started':
    case 'order.delivered':
      return null;
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}
