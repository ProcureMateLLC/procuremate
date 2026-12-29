import { describe, expect, it } from 'vitest';
import type { ErrorEvent } from '@sentry/nextjs';
import {
  scrubEvent,
  scrubLog,
  scrubMeta,
  isServiceWorkerNoise,
  isServerActionNotFound,
  isInAppBridgeNoise,
  isNavigationAbortNoise,
  isPlatformNetworkNoise,
} from '@/lib/observability/scrub';

function makeEvent(over: Partial<ErrorEvent>): ErrorEvent {
  return { type: undefined, ...over };
}

describe('scrubEvent', () => {
  it('redacts sensitive request headers', () => {
    const e = scrubEvent(
      makeEvent({
        request: { headers: { authorization: 'Bearer x', 'content-type': 'application/json' } },
      }),
    );
    expect(e.request?.headers?.authorization).toBe('[redacted]');
    expect(e.request?.headers?.['content-type']).toBe('application/json');
  });

  it('drops the request body and cookies', () => {
    const e = scrubEvent(
      makeEvent({ request: { data: { invoiceText: 'secret' }, cookies: { sb: 'tok' } } }),
    );
    expect(e.request?.data).toBeUndefined();
    expect(e.request?.cookies).toEqual({ redacted: '[redacted]' });
  });

  it('redacts user email but keeps id', () => {
    const e = scrubEvent(makeEvent({ user: { id: 'u1', email: 'a@b.com' } }));
    expect(e.user?.id).toBe('u1');
    expect(e.user?.email).toBe('[redacted]');
  });
});

describe('isServiceWorkerNoise', () => {
  const swEvent = (filename: string, type = 'TypeError', value = 'Failed to fetch') =>
    makeEvent({
      exception: { values: [{ type, value, stacktrace: { frames: [{ filename }] } }] },
    });

  it('drops the next-pwa sw-entry "Failed to fetch" rejection', () => {
    expect(
      isServiceWorkerNoise(swEvent('../../node_modules/@ducanh2912/next-pwa/dist/sw-entry.js')),
    ).toBe(true);
  });

  it('keeps a "Failed to fetch" thrown by real app code', () => {
    expect(isServiceWorkerNoise(swEvent('app/(app)/buy/buy-client.tsx'))).toBe(false);
  });

  it('drops the next-pwa sw-entry "Load failed" rejection (Safari, PM-343)', () => {
    // Safari phrases a failed fetch as "Load failed" where Chrome says "Failed
    // to fetch" — same aborted SW prefetch, different wording.
    expect(
      isServiceWorkerNoise(
        swEvent(
          '../../node_modules/@ducanh2912/next-pwa/dist/sw-entry.js',
          'TypeError',
          'Load failed',
        ),
      ),
    ).toBe(true);
  });

  it('keeps a Safari "Load failed" thrown by real app code', () => {
    expect(
      isServiceWorkerNoise(
        swEvent('app/(app)/inventory/inventory-list.tsx', 'TypeError', 'Load failed'),
      ),
    ).toBe(false);
  });

  it('keeps non-fetch errors even from the service worker', () => {
    expect(isServiceWorkerNoise(swEvent('sw-entry.js', 'RangeError', 'boom'))).toBe(false);
  });

  it('drops a ServiceWorker registration failure with no stacktrace (PM-265)', () => {
    // These arrive as an onunhandledrejection with no frames — the message is
    // the only signal.
    expect(
      isServiceWorkerNoise(
        makeEvent({
          exception: {
            values: [
              {
                type: 'TypeError',
                value:
                  "Failed to register a ServiceWorker for scope ('https://www.procuremateai.com/') with script ('https://www.procuremateai.com/sw.js'): An unknown error occurred when fetching the script.",
              },
            ],
          },
        }),
      ),
    ).toBe(true);
  });

  it('keeps a non-TypeError registration-sounding error', () => {
    expect(
      isServiceWorkerNoise(swEvent('app.tsx', 'Error', 'Failed to register a ServiceWorker')),
    ).toBe(false);
  });

  it('drops the WebKit registration failure with no stacktrace (PM-436)', () => {
    // Same condition as PM-265, Safari's wording: it names the script rather
    // than the API, and arrives via onunhandledrejection with no frames.
    expect(
      isServiceWorkerNoise(
        makeEvent({
          exception: {
            values: [
              {
                type: 'TypeError',
                value: 'Script https://www.procuremateai.com/sw.js load failed',
              },
            ],
          },
        }),
      ),
    ).toBe(true);
  });

  it('keeps a "Script … load failed" for anything other than sw.js', () => {
    // The WebKit branch is pinned to the sw.js filename — a chunk or
    // third-party script failing to load is a different problem and reports.
    expect(
      isServiceWorkerNoise(
        makeEvent({
          exception: {
            values: [
              {
                type: 'TypeError',
                value:
                  'Script https://www.procuremateai.com/_next/static/chunks/main.js load failed',
              },
            ],
          },
        }),
      ),
    ).toBe(false);
  });

  it('drops workbox-window\'s "Error: Rejected" registration rejection (PM-321)', () => {
    // Crawlers / unsupported browsers reject SW registration; workbox-window
    // surfaces it as an onunhandledrejection `Error: Rejected` with its own
    // frames in the stack. Not a TypeError, so the earlier branches miss it.
    expect(
      isServiceWorkerNoise(
        swEvent(
          '../../node_modules/workbox-window/build/workbox-window.prod.es5.mjs',
          'Error',
          'Rejected',
        ),
      ),
    ).toBe(true);
  });

  it('keeps a "Rejected" error thrown by real app code', () => {
    // Same generic message, but no SW-runtime frames → a genuine app error.
    expect(
      isServiceWorkerNoise(
        swEvent('components/inventory/needs-review-modal.tsx', 'Error', 'Rejected'),
      ),
    ).toBe(false);
  });

  it('drops workbox-window dereferencing an absent registration (PM-397)', () => {
    // workbox-window reads `registration.waiting` after a registration the
    // browser never produced, so the registration is `undefined`. Chrome's
    // wording; the frames are workbox's own minified bundle.
    expect(
      isServiceWorkerNoise(
        swEvent(
          '../../node_modules/workbox-window/build/workbox-window.prod.es5.mjs',
          'TypeError',
          "Cannot read properties of undefined (reading 'waiting')",
        ),
      ),
    ).toBe(true);
  });

  it('drops the Safari/WebKit wording of the same workbox deref (PM-397)', () => {
    expect(
      isServiceWorkerNoise(
        swEvent(
          '../../node_modules/workbox-window/build/workbox-window.prod.es5.mjs',
          'TypeError',
          "undefined is not an object (evaluating 'e.fn.waiting')",
        ),
      ),
    ).toBe(true);
  });

  it('keeps an identical undefined-deref TypeError thrown by real app code', () => {
    // Same message shape, no SW-runtime frames → a genuine app bug that must
    // still page someone.
    expect(
      isServiceWorkerNoise(
        swEvent(
          'components/inventory/needs-review-modal.tsx',
          'TypeError',
          "Cannot read properties of undefined (reading 'waiting')",
        ),
      ),
    ).toBe(false);
  });

  it('keeps a workbox deref of a property that is not a registration field', () => {
    // Narrowness check: only the ServiceWorkerRegistration fields workbox reads
    // are treated as noise, not every undefined deref in the bundle.
    expect(
      isServiceWorkerNoise(
        swEvent(
          '../../node_modules/workbox-window/build/workbox-window.prod.es5.mjs',
          'TypeError',
          "Cannot read properties of undefined (reading 'organizationId')",
        ),
      ),
    ).toBe(false);
  });

  it('is safe on an event with no exception', () => {
    expect(isServiceWorkerNoise(makeEvent({}))).toBe(false);
  });
});

describe('isNavigationAbortNoise', () => {
  const abortEvent = (
    filename: string,
    type = 'AbortError',
    value = 'BodyStreamBuffer was aborted',
  ) =>
    makeEvent({
      exception: { values: [{ type, value, stacktrace: { frames: [{ filename }] } }] },
    });

  it("drops the Next.js router's pagehide fetch abort (PM-398)", () => {
    // Next aborts in-flight RSC fetches on `pagehide`; the browser reports the
    // cancelled body stream as an AbortError. Nobody navigated wrong — the user
    // simply left the page.
    expect(
      isNavigationAbortNoise(
        abortEvent('../../../../src/client/components/router-reducer/fetch-server-response.ts'),
      ),
    ).toBe(true);
  });

  it('drops the Safari wording of the same navigation abort', () => {
    expect(
      isNavigationAbortNoise(
        abortEvent(
          '../../../../src/client/components/router-reducer/fetch-server-response.ts',
          'AbortError',
          'Fetch is aborted',
        ),
      ),
    ).toBe(true);
  });

  it('keeps an AbortError raised by real app code', () => {
    // Our own AbortControllers (chat streaming, provider fetches) must still
    // report — a hang there is a real bug.
    expect(isNavigationAbortNoise(abortEvent('lib/chat/stream-client.ts'))).toBe(false);
  });

  it('keeps a non-abort error that happens to sit on router frames', () => {
    expect(
      isNavigationAbortNoise(
        abortEvent(
          '../../../../src/client/components/router-reducer/fetch-server-response.ts',
          'TypeError',
          'boom',
        ),
      ),
    ).toBe(false);
  });

  it('is safe on an event with no exception', () => {
    expect(isNavigationAbortNoise(makeEvent({}))).toBe(false);
  });
});

describe('isPlatformNetworkNoise', () => {
  // The doubled `Error: NetworkError: …` title is a Sentry SDK signature: both the
  // stackless-DOMException branch and the raw-string fallback call
  // `addExceptionTypeValue` with no type, which defaults to the literal 'Error'.
  // Nothing in this app can produce it — apps/web makes no XHR calls, and fetch
  // rejects with a TypeError (PM-509).
  const platformNetworkError = (
    over: {
      frames?: { filename: string }[];
      mechanismType?: string;
      type?: string;
      value?: string;
    } = {},
  ) =>
    makeEvent({
      exception: {
        values: [
          {
            type: over.type ?? 'Error',
            value: over.value ?? 'NetworkError: A network error occurred.',
            mechanism: {
              type: over.mechanismType ?? 'auto.browser.global_handlers.onunhandledrejection',
              handled: false,
            },
            ...(over.frames ? { stacktrace: { frames: over.frames } } : {}),
          },
        ],
      },
    });

  it('drops the frameless platform NetworkError from a global handler (PM-509)', () => {
    expect(isPlatformNetworkNoise(platformNetworkError())).toBe(true);
    expect(isPlatformNetworkNoise(platformNetworkError({ frames: [] }))).toBe(true);
  });

  it('KEEPS the onerror variant, whose one frame names the offending script', () => {
    // `_enhanceEventWithInitialFrame` adds exactly one frame for the onerror
    // path. That variant is diagnosable, so dropping it would destroy the only
    // evidence of where this comes from.
    expect(
      isPlatformNetworkNoise(
        platformNetworkError({
          mechanismType: 'auto.browser.global_handlers.onerror',
          frames: [{ filename: 'https://cdn.x/y.js' }],
        }),
      ),
    ).toBe(false);
  });

  it('KEEPS one that our own code captured deliberately', () => {
    // An explicit `Sentry.captureException` carries the default `generic`
    // mechanism and is also frameless, so without the mechanism gate an
    // app-originated report would be silently swallowed as noise.
    expect(isPlatformNetworkNoise(platformNetworkError({ mechanismType: 'generic' }))).toBe(false);
  });

  it('keeps a real app error that happens to carry the same message', () => {
    expect(
      isPlatformNetworkNoise(
        platformNetworkError({ frames: [{ filename: '/_next/static/chunks/main.js' }] }),
      ),
    ).toBe(false);
  });

  it('keeps the named DOMException, which reports its real type', () => {
    // The stack-bearing branch reports type `NetworkError` and value
    // `A network error occurred.` — a different, attributable event.
    expect(
      isPlatformNetworkNoise(
        platformNetworkError({ type: 'NetworkError', value: 'A network error occurred.' }),
      ),
    ).toBe(false);
  });

  it('keeps an unrelated network-sounding error', () => {
    expect(isPlatformNetworkNoise(platformNetworkError({ value: 'NetworkError: timeout' }))).toBe(
      false,
    );
  });

  it('is safe on an event with no exception', () => {
    expect(isPlatformNetworkNoise(makeEvent({}))).toBe(false);
  });
});

describe('isInAppBridgeNoise', () => {
  it('drops the iOS in-app-browser "window.webkit.messageHandlers" TypeError (PM-368)', () => {
    // Meta's in-app browsers (Instagram/Facebook on iOS) inject a tracking script
    // that posts pagehide events to the native app via the WKWebView bridge. In a
    // WebView where that bridge isn't exposed it throws — from their script, not
    // ours. iOS Safari/WebKit phrases the deref as "undefined is not an object".
    expect(
      isInAppBridgeNoise(
        makeEvent({
          exception: {
            values: [
              {
                type: 'TypeError',
                value: "undefined is not an object (evaluating 'window.webkit.messageHandlers')",
              },
            ],
          },
        }),
      ),
    ).toBe(true);
  });

  it('drops it by the injected function name when the message is minified', () => {
    // A generic message ("undefined is not an object") is only noise when the
    // injected sendDataToNative / sendPageHideMessage frames are on the stack.
    expect(
      isInAppBridgeNoise(
        makeEvent({
          exception: {
            values: [
              {
                type: 'TypeError',
                value: 'undefined is not an object',
                stacktrace: {
                  frames: [{ function: 'sendDataToNative' }, { function: 'sendPageHideMessage' }],
                },
              },
            ],
          },
        }),
      ),
    ).toBe(true);
  });

  it('keeps a real app TypeError that merely mentions undefined', () => {
    expect(
      isInAppBridgeNoise(
        makeEvent({
          exception: {
            values: [
              {
                type: 'TypeError',
                value: "Cannot read properties of undefined (reading 'id')",
                stacktrace: { frames: [{ function: 'InventoryList' }] },
              },
            ],
          },
        }),
      ),
    ).toBe(false);
  });

  it('is safe on an event with no exception', () => {
    expect(isInAppBridgeNoise(makeEvent({}))).toBe(false);
  });
});

describe('isServerActionNotFound', () => {
  const saEvent = (value: string, type = 'Error') =>
    makeEvent({ exception: { values: [{ type, value }] } });

  it('drops the Next.js deploy-skew "Failed to find Server Action" error (PM-328)', () => {
    // Server-action IDs rotate every deploy; a POST carrying a stale/foreign id
    // (deploy skew, or a bot probing /login) is inherent and unactionable.
    expect(
      isServerActionNotFound(
        saEvent(
          'Failed to find Server Action "60a...". This request might be from an older or newer deployment.',
        ),
      ),
    ).toBe(true);
  });

  it('keeps an unrelated server error', () => {
    expect(isServerActionNotFound(saEvent('Cannot read properties of undefined'))).toBe(false);
  });

  it('is safe on an event with no exception', () => {
    expect(isServerActionNotFound(makeEvent({}))).toBe(false);
  });
});

describe('scrubLog', () => {
  it('redacts sensitive log attributes but keeps the rest', () => {
    const log = scrubLog({
      level: 'info',
      message: 'request',
      attributes: { authorization: 'Bearer x', organization_id: 'org9' },
    });
    expect(log.attributes?.authorization).toBe('[redacted]');
    expect(log.attributes?.organization_id).toBe('org9');
  });

  it('handles a log with no attributes', () => {
    const log = scrubLog({ level: 'error', message: 'boom' });
    expect(log.message).toBe('boom');
  });

  it('keeps the usage token counts that scrubMeta lets through', () => {
    const log = scrubLog({
      level: 'info',
      message: 'camera clip read',
      attributes: { prompt_tokens: 37704, thinking_tokens: 816, max_tokens: 8192 },
    });
    expect(log.attributes).toEqual({
      prompt_tokens: 37704,
      thinking_tokens: 816,
      max_tokens: 8192,
    });
  });
});

describe('scrubMeta — usage token counts (WS4-T4-FIX)', () => {
  const COUNT_KEYS = [
    'input_tokens',
    'output_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'thinking_tokens',
    'max_tokens',
  ];

  it.each(COUNT_KEYS)('lets a count through under %s, at the top level and nested', (key) => {
    expect(scrubMeta({ [key]: 816 })).toEqual({ [key]: 816 });
    expect(scrubMeta({ [key]: 0 })).toEqual({ [key]: 0 });
    expect(scrubMeta({ usage: { [key]: 38530 } })).toEqual({ usage: { [key]: 38530 } });
    expect(scrubMeta({ reads: [{ [key]: 10 }] })).toEqual({ reads: [{ [key]: 10 }] });
  });

  it('lets null through as "not reported", the value thinking_tokens takes without a total', () => {
    expect(scrubMeta({ thinking_tokens: null, prompt_tokens: null })).toEqual({
      thinking_tokens: null,
      prompt_tokens: null,
    });
  });

  it.each([
    ['a string', 'sk-live-should-not-leak'],
    ['a numeric string', '816'],
    ['an object', { value: 'nested-secret' }],
    ['an array', ['array-secret']],
    ['an array of numbers', [1, 2, 3]],
    ['a boolean', true],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an unsafe integer', 2 ** 53],
    ['a BigInt', BigInt(816)],
  ])('still redacts %s under an allowlisted count key', (_label, value) => {
    for (const key of COUNT_KEYS)
      expect(scrubMeta({ [key]: value })).toEqual({ [key]: '[redacted]' });
  });

  it.each([
    'token',
    'tokens',
    'access_token',
    'refresh_token',
    'id_token',
    'session_token',
    'token_count',
    'tokens_used',
    'Thinking_Tokens',
    'PROMPT_TOKENS',
    'prompt_tokens_secret',
    'x_prompt_tokens',
    ' prompt_tokens',
    'cache_secret_tokens',
    'p_input_tokens',
    'max_completion_tokens',
    'reasoning_tokens',
    'secret',
    'api_key',
  ])('still redacts a numeric value under the near-miss key %j', (key) => {
    expect(scrubMeta({ [key]: 816 })).toEqual({ [key]: '[redacted]' });
  });

  it('leaves the rest of a clip-read line untouched beside the counts', () => {
    expect(
      scrubMeta({
        camera_id: 'camera-1',
        provider_ms: 5321,
        prompt_tokens: 37704,
        completion_tokens: 10,
        thinking_tokens: 816,
        max_tokens: 8192,
        access_token: 'at-should-not-leak',
      }),
    ).toEqual({
      camera_id: 'camera-1',
      provider_ms: 5321,
      prompt_tokens: 37704,
      completion_tokens: 10,
      thinking_tokens: 816,
      max_tokens: 8192,
      access_token: '[redacted]',
    });
  });
});
