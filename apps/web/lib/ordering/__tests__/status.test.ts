import { describe, expect, it } from 'vitest';
import {
  canRetryOrder,
  hasDefinitiveOrderError,
  isStoreSignInFailure,
  mapProviderStatus,
  recTargetForEvent,
} from '../status';

describe('confirmed order failure', () => {
  it.each(['failed', 'cancelled'] as const)(
    'allows another purchase after the store %s it',
    (status) => {
      expect(canRetryOrder({ status, providerOrderId: 'zn_1' })).toBe(true);
    },
  );

  it('allows a proved-absent send or an outright refusal to start a new tracked attempt', () => {
    for (const code of ['not_placed', 'out_of_stock']) {
      expect(canRetryOrder({ status: 'failed', providerOrderId: null, error: { code } })).toBe(
        true,
      );
    }
  });

  it.each([
    null,
    {},
    { message: 'timeout' },
    { code: '' },
    { code: 'already_exists_unresolvable' },
  ])('keeps an unknown failure uncertain (%j)', (error) => {
    expect(hasDefinitiveOrderError(error)).toBe(false);
    expect(canRetryOrder({ status: 'failed', providerOrderId: null, error })).toBe(false);
  });

  it.each(['pending', 'placing', 'placed'] as const)(
    'never creates a new attempt for a %s order',
    (status) => {
      expect(canRetryOrder({ status, providerOrderId: 'zn_1' })).toBe(false);
    },
  );
});

describe('mapProviderStatus', () => {
  it.each([
    ['pending', 'pending'],
    ['in_progress', 'placing'],
    ['order_placed', 'placed'],
    ['order_failed', 'failed'],
    ['cancelled', 'cancelled'],
    ['cancelled_by_retailer', 'cancelled'],
  ] as const)('maps %s -> %s', (provider, expected) => {
    expect(mapProviderStatus(provider)).toBe(expected);
  });
});

describe('recTargetForEvent', () => {
  it('moves a recommendation to purchased when the retailer accepts', () => {
    expect(recTargetForEvent('order.placed')).toBe('purchased');
  });

  it('moves to awaiting_receipt once tracking exists', () => {
    expect(recTargetForEvent('order.tracking_received')).toBe('awaiting_receipt');
  });

  // Delivery is NOT receipt: counts only move on the human check-in.
  it('does not advance the recommendation on delivery', () => {
    expect(recTargetForEvent('order.delivered')).toBeNull();
  });

  it('reverts to accepted so the user can retry after a failure or cancellation', () => {
    expect(recTargetForEvent('order.failed')).toBe('revert');
    expect(recTargetForEvent('order.cancelled')).toBe('revert');
  });

  it('does nothing on order.started', () => {
    expect(recTargetForEvent('order.started')).toBeNull();
  });
});

describe('isStoreSignInFailure', () => {
  it.each(['login_failed', 'account_locked', 'account_verification_required', 'invalid_login'])(
    'reads %s as the store refusing the connected account',
    (code) => {
      expect(isStoreSignInFailure(code)).toBe(true);
    },
  );

  it.each([null, undefined, '', 'max_price_exceeded', 'product_out_of_stock', 'session_expired'])(
    'does not ask for a reconnect on %s',
    (code) => {
      expect(isStoreSignInFailure(code)).toBe(false);
    },
  );
});
