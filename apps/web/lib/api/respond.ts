import { NextResponse } from 'next/server';
import { ZodError } from 'zod';
import * as Sentry from '@sentry/nextjs';
import { logger } from '@/lib/logger';
import { isUpstreamAuthRejection, UPSTREAM_AUTH_MESSAGE } from '@/lib/api/upstream-auth';
import { UPSTREAM_QUOTA_MESSAGE, isUpstreamQuotaError } from '@/lib/api/upstream-quota';
import { PayloadTooLargeError } from '@/lib/api/read-bounded-body';
import {
  SESSION_UNAVAILABLE_MESSAGE,
  SessionUnavailableError,
} from '@/lib/auth/session-unavailable';

// Client-safe stand-in for any unexpected server error. Raw error messages can
// carry secrets or internal detail (see fromError's 500 branch), so the browser
// only ever sees this — the specifics go to the logger + Sentry.
export const INTERNAL_ERROR_MESSAGE = 'Something went wrong on our end. Please try again.';

export function ok<T>(data: T, init?: ResponseInit) {
  return NextResponse.json({ ok: true, data }, init);
}

export function fail(message: string, status = 400, code?: string) {
  return NextResponse.json({ ok: false, error: { message, code } }, { status });
}

/**
 * True for PostgREST's `{ message, code, details, hint }` error body. Detected
 * structurally, not with `instanceof`, because the runtime value is NOT an
 * instance of postgrest-js's exported `PostgrestError` class — see
 * `captureUnexpected`.
 */
function isPostgrestErrorShape(value: unknown): value is { message: string; code?: unknown } {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  // All four keys are always present on a PostgREST error body. Requiring one of
  // the two that no other SDK's error object carries keeps an ordinary
  // `{ message, code }` — a Node `fs` error, say — from being mislabelled.
  return typeof candidate.message === 'string' && ('details' in candidate || 'hint' in candidate);
}

/**
 * The best one-line description of a non-Error value: its own `message` when it
 * has one, else a key list — which is what Sentry itself falls back to, and what
 * keeps grouping keyed on shape rather than collapsing every object together.
 */
function nonErrorSummary(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
    const keys = Object.keys(value).sort().join(', ');
    return `Object captured with keys: ${keys || '<none>'}`;
  }
  return String(value);
}

/**
 * Report an unexpected fault to Sentry as a REAL `Error`.
 *
 * PostgREST hands its error back as a PLAIN OBJECT: postgrest-js does
 * `error = JSON.parse(body)` and only ever constructs a real `PostgrestError`
 * under `.throwOnError()`, which this codebase does not use. Its `.d.ts`
 * declares `PostgrestError extends Error`, so the type lies — every
 * `failInternal(error)` reads as correct while shipping a non-Error.
 *
 * Sentry flags any captured non-Error as a SYNTHETIC exception. Verified against
 * the SDK build this app loads: the event goes out with `mechanism.synthetic`
 * true, a generic `Error` type, and — because every SDK frame lives under
 * node_modules and so is not in-app — a crash location of `failInternal` itself.
 * Sentry drops the type for a synthetic exception and falls back to naming the
 * issue after that function, which is why ~87 call sites and every Postgres code
 * arrived as ONE issue literally titled "failInternal" (PM-510).
 *
 * Capturing a real Error restores the type, a readable `PostgrestError: <message>`
 * title, and per-fault grouping. `code`/`details`/`hint` used to ride along in the
 * synthetic event's `extra.__serialized__`, which a real Error does not get, so
 * they are re-attached explicitly — `code` as a tag, because it is the field worth
 * searching and alerting on.
 *
 * Logging is deliberately untouched: `logger.error` keeps receiving the raw value,
 * which `scrubMeta` walks field-by-field, so stdout already carries the full
 * PostgREST detail and wrapping there would drop it to `{ name, message, stack }`.
 */
function captureUnexpected(err: unknown): void {
  if (err instanceof Error) {
    Sentry.captureException(err);
    return;
  }
  const isPostgrest = isPostgrestErrorShape(err);
  const reported = new Error(nonErrorSummary(err));
  reported.name = isPostgrest ? 'PostgrestError' : 'NonError';
  const code = isPostgrest && typeof err.code === 'string' ? err.code : '';
  Sentry.captureException(reported, {
    ...(code ? { tags: { pg_code: code } } : {}),
    extra: { original: err },
  });
}

/**
 * Return an unexpected server error to the client WITHOUT leaking its raw
 * message. The detail (which can embed secrets or internal schema — a rotated
 * Stripe key, a Postgres constraint name) goes to logger.error + Sentry; the
 * browser only ever sees INTERNAL_ERROR_MESSAGE. Use this instead of
 * `fail(err.message, 500)` when surfacing a caught DB/IO/SDK error. Controlled,
 * user-facing messages (validation, capability/forbidden RPC contracts) should
 * still use `fail(...)` with an explicit string.
 */
export function failInternal(err: unknown, status = 500) {
  logger.error('api internal error', { error: err });
  captureUnexpected(err);
  return fail(INTERNAL_ERROR_MESSAGE, status, 'internal');
}

// The controlled, user-facing exception prefixes our SECURITY DEFINER RPCs raise.
// Each carries a safe, human-readable message; none is an incident. This is the one
// source of truth for the mapping — both `fromRpcError` (what to return) and
// `isRpcUserError` (is this the guest's fault or ours) read it, so a route counting
// faults can never disagree with the responder about what a fault is.
const RPC_USER_PREFIXES = [
  // `conflict:` is raised by the review RPCs when a row is no longer awaiting
  // review — a lost race or a double-submit, not a fault. 20260722123100 split
  // this out of the old combined `forbidden:` message precisely so a stale or
  // cross-org id could not masquerade as "already reviewed"; keeping the prefix
  // here means routes get that distinction for free instead of re-deriving it.
  { prefix: 'conflict:', status: 409, code: 'conflict', fallback: 'That was already decided' },
  { prefix: 'forbidden:', status: 403, code: 'forbidden', fallback: 'You cannot do that' },
  { prefix: 'not found:', status: 404, code: 'not_found', fallback: 'Not found' },
  { prefix: 'invalid line:', status: 422, code: 'invalid', fallback: 'That request is not valid' },
  { prefix: 'invalid:', status: 422, code: 'invalid', fallback: 'That request is not valid' },
] as const;

/**
 * True when an RPC error is a controlled, user-facing rejection (a bad ask), not an
 * unexpected server fault. Use it where a route must decide whether a failed RPC
 * should page (fault) or is just a business "no" — e.g. a basket loop escalating to
 * 500 only if some line failed on a real fault, not on a plain `invalid:`.
 */
export function isRpcUserError(message?: string | null): boolean {
  const lower = (message ?? '').trim().toLowerCase();
  return RPC_USER_PREFIXES.some((p) => lower.startsWith(p.prefix));
}

/**
 * Map a Postgres/PostgREST RPC error to the right HTTP response by its message
 * prefix. Our SECURITY DEFINER RPCs raise controlled, user-facing exceptions with
 * a semantic prefix — `invalid:` (bad input → 422), `forbidden:` (not allowed →
 * 403), `not found:` (missing → 404). Those are normal operation, not incidents:
 * they carry a safe, human-readable message and must NOT page Sentry or 500.
 * Anything without a known prefix is an unexpected server fault → `failInternal`
 * (500 + Sentry), and its raw message never reaches the client.
 *
 * Use this at every `const { error } = await service.rpc(...)` seam instead of
 * `failInternal(new Error(error.message))`, which mislabels every validation
 * error a guest can trip (asking for a product the room/org doesn't stock, a bad
 * quantity) as a server crash — an opaque 500 to the user and Sentry noise for us
 * (PM-364).
 */
function rpcUserPrefix(raw: string) {
  const lower = raw.toLowerCase();
  return RPC_USER_PREFIXES.find((p) => lower.startsWith(p.prefix));
}

/**
 * The sentence a controlled RPC refusal shows a person: its semantic prefix
 * stripped and the first letter capitalised, so "invalid: that product…" reads
 * "That product…". Null for a message without a known prefix (a fault, whose
 * text must never reach a person) or with nothing after the prefix.
 */
export function rpcUserSentence(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!rpcUserPrefix(trimmed)) return null;
  const stripped = trimmed.replace(/^[a-z][a-z ]*:\s*/i, '');
  return stripped ? stripped.charAt(0).toUpperCase() + stripped.slice(1) : null;
}

export function fromRpcError(err: { message?: string | null }) {
  const raw = (err.message ?? '').trim();
  const match = rpcUserPrefix(raw);
  if (match) {
    logger.warn('api rpc user error', { code: match.code });
    return fail(rpcUserSentence(raw) ?? match.fallback, match.status, match.code);
  }
  // No known prefix → a genuine, unexpected DB fault. Log + Sentry, generic body.
  return failInternal(new Error(raw || 'rpc error'));
}

export function fromError(err: unknown) {
  if (err instanceof SessionUnavailableError) {
    logger.warn('api session lookup unavailable', { error: err });
    return fail(SESSION_UNAVAILABLE_MESSAGE, 503, 'session_unavailable');
  }
  if (err instanceof PayloadTooLargeError) {
    logger.warn('api payload too large', { code: 'payload_too_large' });
    return fail('Request body exceeds the upload limit', 413, 'payload_too_large');
  }
  // Expected client errors (422/429) are logged at warn and NOT sent to Sentry —
  // they're normal operation, not incidents, and would burn the error budget.
  if (err instanceof ZodError) {
    logger.warn('api validation error', { code: 'validation_error' });
    return fail('Validation failed', 422, 'validation_error');
  }
  // Malformed JSON body — `req.json()` throws a SyntaxError. That's a client
  // error (400), not a server fault, and must not page Sentry.
  if (err instanceof SyntaxError) {
    logger.warn('api malformed body', { code: 'bad_json' });
    return fail('Malformed request body', 400, 'bad_json');
  }
  if (err instanceof Error) {
    // Exhausted provider quota needs operator action, not another user attempt.
    // Keep the provider detail server-side and expose one stable, actionable
    // contract to every manual research surface. The message check also
    // catches a provider error that reached here without being converted.
    if (isUpstreamQuotaError(err)) {
      logger.error('api upstream quota exhausted', { code: 'upstream_quota', error: err });
      Sentry.captureException(err);
      return fail(UPSTREAM_QUOTA_MESSAGE, 503, 'upstream_quota');
    }
    // Anthropic 429 rate-limit errors — return a clean message instead of the raw JSON body.
    if (/429|rate.limit/i.test(err.message)) {
      logger.warn('api rate limited', { code: 'rate_limited' });
      return fail(
        'AI rate limit reached — please wait a minute and try again',
        429,
        'rate_limited',
      );
    }
    // An upstream provider rejecting OUR credentials (e.g. a rotated or expired
    // ANTHROPIC_API_KEY) is a deployment fault, not a transient one. Returning
    // the generic 500 tells the user to "try again", which can never succeed —
    // a dead end. Say so plainly instead, and use 503 so clients can tell
    // "misconfigured" apart from "crashed". Still reported: operators must know.
    //
    // The predicate and copy are shared with describeChatFailure so the two
    // surfaces cannot give opposite advice about the same error. The message is
    // a fixed string, never err.message, because provider SDKs put key
    // fingerprints in auth errors — same reason as the generic branch below.
    if (isUpstreamAuthRejection(err)) {
      logger.error('api upstream auth rejected', { code: 'upstream_auth', error: err });
      Sentry.captureException(err);
      return fail(UPSTREAM_AUTH_MESSAGE, 503, 'upstream_auth');
    }
    // Unexpected 5xx: log AND report the full detail, but return a GENERIC
    // message to the client. A raw err.message here can embed secrets — e.g.
    // Stripe's SDK throws "Expired API Key provided: sk_live_…" when the secret
    // key is rotated, which would render the key fingerprint straight into the
    // browser. The detail stays server-side (logger + Sentry) for debugging.
    logger.error('api internal error', { error: err });
    Sentry.captureException(err);
    return fail(INTERNAL_ERROR_MESSAGE, 500, 'internal');
  }
  logger.error('api unknown error', { error: err });
  // Same non-Error trap as failInternal: this branch exists precisely because
  // `err` is not an Error, so capturing it raw would title the issue `fromError`.
  captureUnexpected(err);
  return fail(INTERNAL_ERROR_MESSAGE, 500, 'internal');
}
