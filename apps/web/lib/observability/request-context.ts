/**
 * Request-scoped storage for the correlation id, so stdout can be grouped by
 * request without Sentry and without threading an id through every handler.
 *
 * `request-id.ts` states the gap this closes: stdout lines carried `trace_id`
 * (read from Sentry's active span) and nothing else, so with Sentry disabled
 * there was no way to tell one request's lines from another's in the log drain.
 * Its docblock said this needed "request-scoped storage the App Router does not
 * expose to a synchronous logger" — `AsyncLocalStorage` is exactly that storage,
 * and `enterWith` is what makes it reachable from a synchronous `logger.info()`
 * without wrapping a callback around every route handler.
 *
 * **Why `enterWith` and not `run`.** `run(store, cb)` needs to own the callback,
 * which means wrapping all 136 handlers — the version of this that never gets
 * finished. `enterWith` mutates the *current* async context instead, so the two
 * seams every request already passes through (`requireSession`,
 * `authenticateAgent`) can set it in one line and every later `await` in that
 * request inherits it.
 *
 * **The isolation guarantee, and its one sharp edge.** Measured against a real
 * `http.createServer` with three deliberately overlapping requests: each handler
 * read back its own id after awaiting, none saw another's, and none polluted the
 * server's ambient context. That is the guarantee that matters — an inbound
 * request is its own async root, so concurrent requests cannot contaminate each
 * other.
 *
 * The sharp edge is that `enterWith` *does* propagate to an awaiting parent
 * context (a plain `Promise.resolve().then(...)` is not a fresh root). Nothing
 * in the request path is affected by that, and the blast radius is bounded: the
 * only consequence is an extra `request_id` field on a log line. It matters for
 * tests, which is why they root each case in an `AsyncResource` rather than a
 * bare promise — without that they inherit the previous test's id and pass or
 * fail by ordering.
 *
 * Server-only. Nothing under `'use client'` imports `lib/logger`, which is what
 * keeps `node:async_hooks` out of the browser bundle.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

interface RequestContext {
  requestId: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/**
 * Bind this request's correlation id to the current async context.
 *
 * Falsy input is ignored rather than stored: the seams read a header that may
 * be absent, and a missing value must not blank out correlation something
 * upstream already established.
 *
 * Fails open. Correlation is telemetry; it must never be why a request 500s.
 */
export function enterRequestContext(requestId: string | null | undefined): void {
  if (!requestId) return;
  try {
    storage.enterWith({ requestId });
  } catch {
    // swallow — no request-scoped correlation, but the request proceeds
  }
}

/** This request's correlation id, or `undefined` outside a request. */
export function getRequestId(): string | undefined {
  try {
    return storage.getStore()?.requestId;
  } catch {
    return undefined;
  }
}
