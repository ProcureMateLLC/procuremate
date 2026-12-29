import type { MobilePlacedOrder } from '@procuremate/shared-types';

import { isApiProblem } from '../../lib/api/envelope';

/**
 * What an order attempt means for the person (PM-537). An order spends real
 * money at a real store, so a failure is only ever called a refusal when the
 * order certainly did not go through; anything that may have happened after it
 * reached the store is "pending", and the phone says so instead of inviting a
 * second order.
 */

export type OrderFailure =
  Readonly<{ kind: 'pending' }> | Readonly<{ kind: 'refused'; message: string }>;

export type OrderOutcomeCopy = Readonly<{ title: string; message: string }>;

const NOT_SENT = "ProcureMate couldn't send the order. Nothing was sent. Try again.";
export const OFFLINE_REFUSAL = "You're offline. Nothing was sent. Connect and try again.";
const PENDING: OrderFailure = { kind: 'pending' };

/**
 * A refusal made before anything reached the store (the phone refused to send
 * it or was offline before sending, a gate refused it, a checkout rule refused
 * it) or the store's own definite "no" is `refused`, with the reason to show.
 * A timeout, a connection that dropped once the order was sent, a cancelled
 * request, an unreadable answer to a sent order, and any 5xx without a refusal
 * code are `pending`: the order may have been placed.
 */
export function classifyOrderFailure(error: unknown): OrderFailure {
  if (!isApiProblem(error)) return PENDING;
  switch (error.kind) {
    case 'offline':
      return error.notSent === true ? refused(OFFLINE_REFUSAL) : PENDING;
    case 'timeout':
    case 'aborted':
      return PENDING;
    case 'unauthorized':
      return refused('Sign in again, then place the order. Nothing was sent.');
    case 'rate_limited':
      return refused(
        'Too many orders in a short time. Wait a minute, then try again. Nothing was sent.',
      );
    case 'forbidden':
    case 'locked':
    case 'not_found':
    case 'validation':
    case 'conflict':
      return refused(error.message);
    case 'incompatible':
      // Status 0: refused on the device, never sent. A 4xx: refused before the
      // order was handled (an outdated app gets 409). Anything else is an
      // answer to a sent order that the phone could not read.
      if (error.status === 0) return refused(NOT_SENT);
      return isClientError(error.status) ? refused(error.message) : PENDING;
    case 'server':
      if (error.status === 0) return refused(NOT_SENT);
      if (isClientError(error.status)) return refused(error.message);
      // Ordering has no credentials, or the store refused ours: no order exists.
      if (error.code === 'not_configured') {
        return refused("Ordering isn't available right now. Nothing was sent.");
      }
      if (error.code === 'rate_limit_unavailable') return refused(error.message);
      return PENDING;
  }
}

export function describePlacedOrder(order: MobilePlacedOrder, store: string): OrderOutcomeCopy {
  const copy = placedCopy(order.status, store);
  if (!order.alreadyPlaced) return copy;
  return {
    title: copy.title,
    // The order key is the workspace's, so a teammate may be the one who sent it.
    message: `This order was already sent today, so nothing new was ordered. ${copy.message}`,
  };
}

/** The honest screen for an order whose answer never arrived. */
export function describePendingOrder(store: string): OrderOutcomeCopy {
  return {
    title: 'Awaiting confirmation',
    message: `We harbor't heard back from ${store} yet, so this order may already be placed. Don't order it again. Check Orders in a few minutes, and if it still isn't confirmed, check your ${store} account's orders first.`,
  };
}

function placedCopy(status: MobilePlacedOrder['status'], store: string): OrderOutcomeCopy {
  switch (status) {
    case 'placed':
      return { title: 'Order placed', message: `${store} placed your order. It's in Orders now.` };
    case 'pending':
    case 'placing':
      return {
        title: 'Order sent',
        message: `${store} is placing your order. Orders will update when it's confirmed.`,
      };
    case 'failed':
      return {
        title: 'Order not placed',
        message: `${store} didn't complete this order. Check the reason in Orders, then try again with the same items.`,
      };
    case 'cancelled':
      return {
        title: 'Order cancelled',
        message: `${store} cancelled this order. Check the reason in Orders, then try again with the same items.`,
      };
  }
}

function refused(message: string): OrderFailure {
  return { kind: 'refused', message };
}

function isClientError(status: number): boolean {
  return status >= 400 && status < 500;
}
