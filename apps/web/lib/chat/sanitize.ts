import type { SanitizedErrorCategory } from './types';
import { isUpstreamAuthRejection, UPSTREAM_AUTH_MESSAGE } from '@/lib/api/upstream-auth';

/**
 * An error a tool builder authored FOR A PERSON: a sanitized category plus the
 * guidance the model (or the failed-write receipt) should relay — "no vendor
 * named X, add it first", "memory is full, ask which note to forget". Throwing a
 * plain Error collapsed all of that to the bare category, so Argus relayed
 * "temporary failure" for a vendor it had just been told didn't exist. Raw
 * driver errors stay plain Errors and still collapse to a category.
 */
export class ToolError extends Error {
  constructor(
    readonly category: SanitizedErrorCategory,
    readonly detail: string,
  ) {
    super(detail);
    this.name = 'ToolError';
  }
}

export function sanitizeToolError(err: unknown): SanitizedErrorCategory {
  if (err instanceof ToolError) return err.category;
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const lower = msg.toLowerCase();

  if (lower.includes('forbidden') || lower.includes('permission')) return 'permission denied';
  if (lower.includes('not found') || lower.includes('does not exist')) return 'not found';
  if (lower.includes('invalid') || lower.includes('validation')) return 'invalid input';
  return 'temporary failure';
}

/**
 * Messages our own gated RPCs raise deliberately, phrased for a person and
 * containing no ids or internal names. `apply_transfer` in particular checks the
 * move quantity against live on-hand INSIDE the transaction, so its refusal is
 * both authoritative and exactly what the user needs to hear — collapsing it to
 * the bare "invalid input" category throws away the only useful part ("only 8 on
 * hand to move"). This matters most for an edited proposal, where the number the
 * user just typed is the thing being rejected.
 *
 * Strictly an allowlist of prefixes we author. Anything else still collapses to
 * a category, so a raw Postgres error can never reach the user.
 */
const SAFE_RPC_PREFIXES = ['invalid: '];

/** One receipt-sized sentence: whitespace collapsed, capped, capitalised. */
function receiptSentence(text: string): string {
  const detail = text.replace(/\s+/g, ' ').trim().slice(0, 160);
  return detail ? detail.charAt(0).toUpperCase() + detail.slice(1) : '';
}

/**
 * A sentence to show on a failed write receipt. Falls back to the sanitized
 * category, so the caller always has something safe to render.
 */
export function writeFailureMessage(err: unknown): string {
  if (err instanceof ToolError) return receiptSentence(err.detail) || err.category;
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  for (const prefix of SAFE_RPC_PREFIXES) {
    // startsWith, NOT indexOf: a substring scan would surface the tail of ANY
    // error that merely contains "invalid: " somewhere — including one where a
    // driver appended its own detail after our text. This function is applied
    // to the whole confirm dispatch, which reaches Tavily/Claude and storage
    // too, not only our own gated RPCs.
    if (!raw.startsWith(prefix)) continue;
    const detail = receiptSentence(raw.slice(prefix.length));
    if (detail) return detail;
  }
  return sanitizeToolError(err);
}

/**
 * A user-facing message for a WHOLE chat turn that failed — the model/provider
 * call itself blew up (bad key, rate-limit, outage), not a single tool.
 * Crucially distinct from `sanitizeToolError`: an auth/rate-limit/server error
 * must NEVER surface as "invalid input", which reads as "you typed something
 * wrong" and blames the user for a backend problem. This is what the user sees
 * when even the OpenAI fallback can't produce a reply.
 */
export function describeChatFailure(err: unknown): string {
  // Credentials being rejected is NOT transient — "try again in a moment" is a
  // dead end there. Checked first, and via the same predicate fromError uses, so
  // the streaming chat path and the plain API path cannot give opposite advice
  // about the same error.
  if (isUpstreamAuthRejection(err)) return UPSTREAM_AUTH_MESSAGE;
  const status = (err as { status?: number })?.status;
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  const isInfra =
    (typeof status === 'number' &&
      (status === 401 || status === 403 || status === 429 || status >= 500)) ||
    msg.includes('api key') ||
    msg.includes('authentication') ||
    msg.includes('rate limit') ||
    msg.includes('overloaded') ||
    msg.includes('fetch failed') ||
    msg.includes('timeout') ||
    msg.includes('econn');
  return isInfra
    ? 'Argus is temporarily unavailable. Please try again in a moment.'
    : "Argus couldn't finish that — please try again.";
}
