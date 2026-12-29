/**
 * Request correlation at the HTTP boundary.
 *
 * The foundations audit found no correlation id anywhere in the request path:
 * nothing tied one log line to the request that produced it, or across the
 * agent → API → DB hop. (The pre-existing `requestId` identifiers in `lib/` are
 * domain objects — stock requests — not HTTP correlation. Hence the explicit
 * `x-request-id` / `requestId` naming here, kept distinct from those.)
 *
 * Two mechanisms cover different gaps and neither requires touching a handler:
 *
 *  1. **`x-request-id`** (this file + `middleware.ts`) — works with no
 *     dependencies, survives Sentry being disabled, is visible to the caller on
 *     the response, and can be supplied by an upstream so the on-site agent can
 *     correlate its own logs with the API's.
 *  2. **`trace_id`** (`lib/logger.ts`) — pulled from Sentry's active span, so
 *     every log line correlates automatically with the Sentry issue and trace
 *     without any call site passing anything.
 *
 * `setRequestScope` joins the two: it stamps the id as a Sentry tag from the
 * seams every request already passes through — `requireSession` (reached by 93
 * API routes via `getSession`, plus 37 page/component call sites) and
 * `authenticateAgent` (the 6 token-authenticated agent routes; `agent/pair/start`
 * and `agent/pair/poll` run before a token exists and are excluded) — so no
 * handler has to remember.
 *
 * Those same two seams also call `enterRequestContext`
 * (`request-context.ts`), which puts the id on every stdout line of the request.
 * That closes the limit this file used to record — stdout carried `trace_id`
 * and nothing else, so with Sentry disabled there was no correlation in stdout
 * at all. The storage it said the App Router does not expose is
 * `AsyncLocalStorage`, reachable from a synchronous logger via `enterWith`.
 *
 * **What is still true:** request-scoped storage only exists from the seam
 * onward. The refusals in `middleware.ts` (the 413 body-limit guard and the 409
 * mobile-version guard) run before it, so their warn line passes `request_id`
 * explicitly. The two pairing routes that run before a token exists are
 * correlated by the response header and by trace, not by a stdout `request_id`.
 */

import * as Sentry from '@sentry/nextjs';

export const REQUEST_ID_HEADER = 'x-request-id';

/** Max length accepted from an upstream, to bound what reaches the log drain. */
const MAX_INBOUND_LENGTH = 200;

/**
 * Only `[A-Za-z0-9_-]`. An inbound id is attacker-controllable and lands in
 * structured logs, so anything that could forge a field boundary, inject a
 * newline, or smuggle a header value is rejected outright rather than escaped.
 */
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Reuse a caller-supplied `x-request-id` when it is safe, otherwise mint one.
 *
 * Reusing matters for the agent hop: the on-site agent can stamp its own id and
 * see the same value in the API's logs. Validation matters because that id is
 * then written into every log line for the request.
 */
export function readOrCreateRequestId(headers: Headers): string {
  const inbound = headers.get(REQUEST_ID_HEADER);
  if (inbound && inbound.length <= MAX_INBOUND_LENGTH && SAFE_ID.test(inbound)) {
    return inbound;
  }
  return crypto.randomUUID();
}

/**
 * Join the client-visible id to the server-side telemetry.
 *
 * Without this the two halves never meet: a caller quotes the `x-request-id`
 * from their response, while the logs and Sentry only carry `trace_id`. There
 * is no query that gets from one to the other. Stamping it on the Sentry scope
 * puts both on the same event, so "here's my request id" becomes a search.
 *
 * Deliberately mirrors `setTenantScope`'s fail-open contract (it lives in
 * `tenant-context.ts` and is stamped at the same `requireSession` seam) rather
 * than inventing a second way to tag a request. It is kept in this module
 * because the header name, the reader and the stamper are one cohesive unit.
 *
 * Fails open: Sentry may be uninitialised (local dev without a DSN, unit tests),
 * and observability must never break a request.
 */
export function setRequestScope(requestId: string | null | undefined): void {
  if (!requestId) return;
  try {
    Sentry.setTag('request_id', requestId);
  } catch {
    // swallow — never let telemetry break the request
  }
}
