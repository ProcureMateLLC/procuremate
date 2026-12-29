import type { StreamingAnthropic, StreamedTurn, AnthropicResponse } from './anthropic-stream';

/**
 * Decide whether a provider error should trigger a fallback to the other
 * provider. Auth (401/403), rate-limit (429), and server errors (5xx) are
 * worth retrying elsewhere; a 400 (genuinely bad request) would fail the same
 * way on either provider, so it is NOT retried. A user-initiated abort is never
 * retried.
 */
export function isRetryableProviderError(err: unknown): boolean {
  if (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError') {
    return false;
  }
  const status = (err as { status?: number })?.status;
  if (typeof status === 'number') {
    return status === 401 || status === 403 || status === 429 || status >= 500;
  }
  // No HTTP status ⇒ likely a transport failure; retry only when the message
  // looks like one (DNS, connection reset, timeout, socket). Anything else with
  // no status is NOT retried.
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  return (
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('econn') ||
    msg.includes('timeout') ||
    msg.includes('socket')
  );
}

/**
 * Wrap a primary `StreamingAnthropic` so that if a turn fails with a retryable
 * provider error BEFORE it has streamed any text, the same request is re-run
 * against a lazily-built fallback provider and its reply is streamed instead.
 *
 * Falling back is skipped once the primary has emitted text (re-running would
 * duplicate the answer). In practice the failure we care about — a bad/expired
 * API key — rejects on the first call before any text, so the fallback is clean.
 * The fallback provider is built lazily so no client is constructed on the happy
 * path.
 */
export function createFallbackStreaming(
  primary: StreamingAnthropic,
  makeFallback: () => StreamingAnthropic,
  opts?: {
    isRetryable?: (err: unknown) => boolean;
    onFallback?: (err: unknown) => void;
  },
): StreamingAnthropic {
  const retryable = opts?.isRetryable ?? isRetryableProviderError;
  return {
    streamMessage(req, signal): StreamedTurn {
      let textCb: (delta: string) => void = () => {
        /* replaced by onText() before finalMessage() runs */
      };
      let primaryEmittedText = false;
      return {
        onText(cb) {
          textCb = cb;
        },
        async finalMessage(): Promise<AnthropicResponse> {
          const primaryTurn = primary.streamMessage(req, signal);
          primaryTurn.onText((d) => {
            primaryEmittedText = true;
            textCb(d);
          });
          try {
            return await primaryTurn.finalMessage();
          } catch (err) {
            if (primaryEmittedText || !retryable(err)) throw err;
            opts?.onFallback?.(err);
            const fallbackTurn = makeFallback().streamMessage(req, signal);
            fallbackTurn.onText((d) => textCb(d));
            return await fallbackTurn.finalMessage();
          }
        },
      };
    },
  };
}
