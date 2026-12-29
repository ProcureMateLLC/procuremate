import type { MobilePlacedOrder } from '@procuremate/shared-types';

import { ApiAbortError, type ApiProblem } from '../../../lib/api/envelope';
import {
  classifyOrderFailure,
  describePendingOrder,
  describePlacedOrder,
} from '../checkout-outcome';

const NOT_SENT = "ProcureMate couldn't send the order. Nothing was sent. Try again.";

// Anything that may have happened after the order reached the store is
// "pending": the honest answer is that we don't know yet, and ordering again
// could buy twice.
it.each<[string, unknown]>([
  ['a timeout', { kind: 'timeout', message: 'The request timed out' }],
  // A fetch that failed after it started: the order may have reached the store.
  ['a dropped connection', { kind: 'offline', message: 'You appear to be offline' }],
  ['a cancelled request', new ApiAbortError()],
  ['an unknown store error', { kind: 'server', status: 502, message: 'x', code: 'provider_error' }],
  ['an internal error', { kind: 'server', status: 500, message: 'x', code: 'internal' }],
  ['a gateway timeout', { kind: 'server', status: 504, message: 'x' }],
  ['an unreadable success', { kind: 'incompatible', status: 200, message: 'x' }],
  ['an unreadable gateway error', { kind: 'incompatible', status: 504, message: 'x' }],
  ['something that is not an API problem', new Error('boom')],
  ['a thrown string', 'boom'],
])('treats %s as possibly placed', (_label, error) => {
  expect(classifyOrderFailure(error)).toEqual({ kind: 'pending' });
});

// A refusal made before anything reached the store, or the store's own
// definite "no", keeps the lines and says why.
it.each<[string, ApiProblem, string]>([
  [
    'a session that could not be read',
    { kind: 'server', status: 0, message: 'ProcureMate could not read your secure session' },
    NOT_SENT,
  ],
  [
    // Offline before anything left the phone (no connection, or a session that
    // could not be refreshed): nothing reached ProcureMate, let alone the store.
    'an order that never left the phone',
    { kind: 'offline', message: 'You appear to be offline', notSent: true },
    "You're offline. Nothing was sent. Connect and try again.",
  ],
  [
    'a request refused on the device',
    { kind: 'incompatible', status: 0, message: 'Invalid route ID' },
    NOT_SENT,
  ],
  [
    'ordering that is not set up',
    {
      kind: 'server',
      status: 503,
      message: 'Ordering is not configured yet (missing ZINC_API_KEY)',
      code: 'not_configured',
    },
    "Ordering isn't available right now. Nothing was sent.",
  ],
  [
    'a store that refused our credentials',
    {
      kind: 'server',
      status: 503,
      message: "Ordering isn't available right now. Nothing was sent.",
      code: 'not_configured',
    },
    "Ordering isn't available right now. Nothing was sent.",
  ],
  [
    'a limiter that is unavailable',
    {
      kind: 'server',
      status: 503,
      message: 'This action is temporarily unavailable. Please try again shortly.',
      code: 'rate_limit_unavailable',
    },
    'This action is temporarily unavailable. Please try again shortly.',
  ],
  [
    'a signed-out session',
    { kind: 'unauthorized', status: 401, message: 'Unauthorized' },
    'Sign in again, then place the order. Nothing was sent.',
  ],
  [
    'too many orders at once',
    { kind: 'rate_limited', status: 429, message: 'Too many requests' },
    'Too many orders in a short time. Wait a minute, then try again. Nothing was sent.',
  ],
  [
    'a changed price',
    {
      kind: 'conflict',
      status: 409,
      message: 'Prices changed — review the cart and try again.',
      code: 'price_changed',
    },
    'Prices changed — review the cart and try again.',
  ],
  [
    'an item already on the way',
    {
      kind: 'conflict',
      status: 409,
      message: 'This item is already on the way. Check it in when it arrives before ordering more.',
      code: 'already_on_the_way',
    },
    'This item is already on the way. Check it in when it arrives before ordering more.',
  ],
  [
    'the store refusing the order',
    {
      kind: 'conflict',
      status: 409,
      message: 'The store did not accept this order: out of stock',
      code: 'provider_rejected',
    },
    'The store did not accept this order: out of stock',
  ],
  [
    'an incomplete address',
    {
      kind: 'validation',
      status: 422,
      message: 'Add a full delivery address for this building before ordering.',
      code: 'incomplete_ship_to',
    },
    'Add a full delivery address for this building before ordering.',
  ],
  [
    'staff',
    {
      kind: 'forbidden',
      status: 403,
      message: 'Only owners and managers can place orders',
      code: 'capability',
    },
    'Only owners and managers can place orders',
  ],
  [
    'a locked workspace',
    { kind: 'locked', status: 402, message: 'Reactivate billing to continue' },
    'Reactivate billing to continue',
  ],
  [
    'an outdated app',
    { kind: 'incompatible', status: 409, message: 'Update ProcureMate to continue' },
    'Update ProcureMate to continue',
  ],
  [
    'another refusal the server could not word',
    { kind: 'server', status: 413, message: 'Request too large' },
    'Request too large',
  ],
])('refuses %s with a reason, nothing placed', (_label, problem, message) => {
  expect(classifyOrderFailure(problem)).toEqual({ kind: 'refused', message });
});

describe('describePlacedOrder', () => {
  const order = (
    status: MobilePlacedOrder['status'],
    alreadyPlaced = false,
  ): MobilePlacedOrder => ({
    status,
    alreadyPlaced,
  });

  it.each<[MobilePlacedOrder['status'], string, string]>([
    ['placed', 'Order placed', "Amazon placed your order. It's in Orders now."],
    [
      'pending',
      'Order sent',
      "Amazon is placing your order. Orders will update when it's confirmed.",
    ],
    [
      'placing',
      'Order sent',
      "Amazon is placing your order. Orders will update when it's confirmed.",
    ],
    [
      'failed',
      'Order not placed',
      "Amazon didn't complete this order. Check the reason in Orders, then try again with the same items.",
    ],
    [
      'cancelled',
      'Order cancelled',
      'Amazon cancelled this order. Check the reason in Orders, then try again with the same items.',
    ],
  ])('words a %s order', (status, title, message) => {
    expect(describePlacedOrder(order(status), 'Amazon')).toEqual({ title, message });
  });

  // The order key is the workspace's, not the person's: a teammate may be the
  // one who sent it.
  it.each<[MobilePlacedOrder['status'], string, string]>([
    ['failed', 'Order not placed', "Amazon didn't complete this order."],
    ['cancelled', 'Order cancelled', 'Amazon cancelled this order.'],
  ])('says how to try again today when the order sent earlier was %s', (status, title, what) => {
    expect(describePlacedOrder(order(status, true), 'Amazon')).toEqual({
      title,
      message: `This order was already sent today, so nothing new was ordered. ${what} Check the reason in Orders, then try again with the same items.`,
    });
  });

  it('says so, without saying who sent it, when the same order was already sent today', () => {
    expect(describePlacedOrder(order('placed', true), 'Amazon')).toEqual({
      title: 'Order placed',
      message:
        "This order was already sent today, so nothing new was ordered. Amazon placed your order. It's in Orders now.",
    });
  });
});

it('words the honest pending screen', () => {
  expect(describePendingOrder('Walmart')).toEqual({
    title: 'Awaiting confirmation',
    message:
      "We harbor't heard back from Walmart yet, so this order may already be placed. Don't order it again. Check Orders in a few minutes, and if it still isn't confirmed, check your Walmart account's orders first.",
  });
});
