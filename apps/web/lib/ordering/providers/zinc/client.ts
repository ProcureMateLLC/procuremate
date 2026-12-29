import { logger } from '@/lib/logger';
import {
  ProviderAuthError,
  ProviderRejectedError,
  ProviderTimeoutError,
  ProviderTransientError,
} from '@/lib/ordering/provider';

/**
 * The single Zinc request seam owns timeout, backoff, and error mapping,
 * so no caller invents its own.
 *
 * The API key rides in the Authorization header and the body carries the
 * shipping address and (at connect time) a retailer password — none of it is
 * ever logged.
 */

const BASE_URL = 'https://api.zinc.com';
const REQUEST_TIMEOUT_MS = 30_000;
// Delay BEFORE each attempt: immediate, then 1s, then 3s.
const RETRY_BACKOFF_MS = [0, 1000, 3000] as const;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * Zinc's error envelope: `{ "error": { "code", "message", "details" } }`. The
 * code is the contract the adapter keys on (`already_exists` is a success on a
 * retry), so it is read from exactly where Zinc puts it — a flat read returned
 * `http_409` for every rejection and the recovery never fired.
 */
interface ZincErrorBody {
  error?: { code?: string; message?: string };
  /** The Product API's error shape: a bare sentence (402 wallet, 422 store not served). */
  detail?: unknown;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function zincRequest<T>(
  path: string,
  init: { method: 'GET' | 'POST' | 'DELETE'; body?: unknown; apiKey: string },
): Promise<T> {
  let lastTransient: Error | null = null;

  for (let attempt = 0; attempt < RETRY_BACKOFF_MS.length; attempt++) {
    const delay = RETRY_BACKOFF_MS[attempt];
    if (delay && !process.env.VITEST) await sleep(delay);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let res: Response;
    try {
      res = await fetch(`${BASE_URL}${path}`, {
        method: init.method,
        headers: {
          Authorization: `Bearer ${init.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        lastTransient = new ProviderTimeoutError('zinc');
      } else {
        lastTransient = new ProviderTransientError('zinc', 'network error calling Zinc');
      }
      logger.warn('zinc: request failed, may retry', { attempt, path });
      continue;
    } finally {
      clearTimeout(timer);
    }

    if (res.ok) {
      // 204 carries no body by design (a DELETE): a success, not a truncated
      // reply — retrying it reaches a 404 for the thing just deleted.
      if (res.status === 204) return undefined as T;
      // A 2xx with an empty or non-JSON body (proxy truncation, gateway hiccup)
      // must not escape as a raw SyntaxError — on a POST /orders Zinc may have
      // accepted, so treat it as retryable rather than a hard failure.
      try {
        return (await res.json()) as T;
      } catch {
        lastTransient = new ProviderTransientError(
          'zinc',
          'Zinc returned an unparseable success body',
        );
        logger.warn('zinc: unparseable 2xx body', { attempt, path });
        continue;
      }
    }

    const body = (await res.json().catch(() => ({}))) as ZincErrorBody;
    const detail = {
      ...body.error,
      message: body.error?.message ?? (typeof body.detail === 'string' ? body.detail : undefined),
    };

    // Auth failures are a server/connection misconfiguration, not transient.
    if (res.status === 401 || res.status === 403) {
      throw new ProviderAuthError('zinc', detail.message ?? 'Zinc rejected the credentials');
    }

    if (RETRYABLE_STATUS.has(res.status)) {
      lastTransient = new ProviderTransientError('zinc', `Zinc returned ${res.status}`);
      logger.warn('zinc: retryable status', { status: res.status, attempt, path });
      continue;
    }

    // Any other 4xx is a decision, not a blip — surface the provider's code so
    // the caller can distinguish already_exists (a success) from a rejection.
    throw new ProviderRejectedError(
      'zinc',
      detail.code ?? `http_${res.status}`,
      detail.message ?? `Zinc rejected the request (${res.status})`,
    );
  }

  throw lastTransient ?? new ProviderTransientError('zinc', 'Zinc request failed');
}
