import { fail, failInternal, isRpcUserError } from '@/lib/api/respond';

/**
 * Map a failed decision RPC (approve / deny / mark-sent) to a response.
 *
 * These differ from the generic `fromRpcError` on purpose: a decided-or-wrong-state
 * request is a **409 conflict** here (the id was valid, the state wasn't), not the 422
 * `fromRpcError` returns for bad input. `not found:` is a 404; anything without a known
 * user-error prefix is a genuine fault → 500 + Sentry, raw message never shown.
 *
 * Classification goes through the shared `isRpcUserError` (one source of truth), so a
 * bare `invalid:` / `forbidden:` with no trailing text is still treated as the user's
 * business — the hand-rolled `/^(?:invalid|forbidden): (.+)$/` it replaces required text
 * after the prefix and would have mislabeled a bare prefix as a 500.
 */
export function failDecisionRpc(message: string) {
  if (message.startsWith('not found')) return fail('Request not found', 404);
  if (isRpcUserError(message)) {
    // Strip the semantic prefix and capitalise: "invalid: request is not open" → "Request is not open".
    const stripped = message.replace(/^[a-z][a-z ]*:\s*/i, '').trim();
    const friendly = stripped ? stripped.charAt(0).toUpperCase() + stripped.slice(1) : '';
    return fail(
      friendly || 'That request can no longer be actioned',
      409,
      'request_action_rejected',
    );
  }
  return failInternal(new Error(message));
}
