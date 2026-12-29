/**
 * Which request states mean "this command already happened".
 *
 * The four stock-request RPCs are already safe against a double write: each one
 * takes `select ... for update` and refuses unless the row is in the exact state
 * it transitions FROM. Nothing here is trying to fix a correctness problem —
 * that one does not exist, and adding a durable request key would be a second
 * mechanism for a property the database already guarantees.
 *
 * The problem is what a handheld sees. Approve on a bad link, lose the response,
 * tap again: the row is now `approved`, the RPC refuses, and the person is told
 * "request is not open (approved)" for something that plainly worked. They
 * either give up or go looking for a bug. This maps the refusal back to the
 * truth — the command's effect is in place — so the retry reports success.
 *
 * The lists are deliberately forward-looking. A request that has moved PAST the
 * state a command produces (approved, then sent, then received) still means that
 * command happened, so a late retry of `approve` on an `in_transit` row is a
 * replay, not a conflict.
 */
export type RequestCommand = 'approve' | 'decline' | 'send' | 'receive';

export type RequestStatus =
  'requested' | 'approved' | 'in_transit' | 'received' | 'denied' | 'cancelled';

const REPLAY_STATES: Readonly<Record<RequestCommand, readonly RequestStatus[]>> = {
  approve: ['approved', 'in_transit', 'received'],
  // A denial is terminal; nothing follows it that would still imply it happened.
  decline: ['denied'],
  send: ['in_transit', 'received'],
  receive: ['received'],
};

/**
 * True when `status` shows the command's effect is already in place.
 *
 * `cancelled` is never a replay of anything: a cancelled request was taken out
 * of the flow, which is a different outcome from the one the caller asked for
 * and must keep surfacing as a conflict.
 */
export function isRequestReplay(command: RequestCommand, status: RequestStatus): boolean {
  return REPLAY_STATES[command].includes(status);
}
