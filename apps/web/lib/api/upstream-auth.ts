/*
 * One predicate for "an upstream provider rejected OUR credentials".
 *
 * This is deliberately shared: `fromError` (lib/api/respond.ts) and
 * `describeChatFailure` (lib/chat/sanitize.ts) both classify this condition and
 * previously disagreed about it — one told the user to try again in a moment,
 * the other that retrying would not help. Same fact, opposite advice.
 *
 * Retrying genuinely cannot fix a rotated or revoked key, so the non-retryable
 * wording is the correct one and both callers now derive it from here.
 *
 * Kept free of logger/Sentry imports so either layer can use it cheaply.
 */

/** Wire strings the providers we call actually emit on a 401. */
const AUTH_REJECTION = [
  // Anthropic: {"type":"authentication_error","message":"API key is invalid."}
  'authentication_error',
  'invalid x-api-key',
  'api key is invalid',
  // OpenAI: {"code":"invalid_api_key","message":"Incorrect API key provided: sk-…"}
  'invalid_api_key',
  'incorrect api key',
];

/**
 * True when the error is an upstream provider refusing our credentials, as
 * opposed to a transient outage or rate limit. Matched on the message because
 * provider SDKs surface the wire body there rather than as a typed error.
 */
export function isUpstreamAuthRejection(err: unknown): boolean {
  const message = err instanceof Error ? err.message.toLowerCase() : '';
  if (!message) return false;
  return AUTH_REJECTION.some((needle) => message.includes(needle));
}

/**
 * Shown to end users. Provider-neutral on purpose: `fromError` is the generic
 * responder for every route, so naming one feature here would tell someone
 * uploading an invoice that the chat assistant is down.
 */
export const UPSTREAM_AUTH_MESSAGE =
  "This isn't working right now, and retrying won't help — please tell your administrator.";
