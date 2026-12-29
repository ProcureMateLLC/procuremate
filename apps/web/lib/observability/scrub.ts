import type { ErrorEvent } from '@sentry/nextjs';

// Header/field names whose values must never reach Sentry.
const SENSITIVE =
  /^(authorization|cookie|set-cookie|x-api-key|x-cron-secret|password|token|access[_-]?token|refresh[_-]?token|service[_-]?role)/i;

/**
 * beforeSend hook: strip secrets and PII before an event leaves the process.
 * Request bodies are dropped wholesale (invoices/chat can contain PII); user
 * email is redacted but the id is kept for per-user grouping.
 */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  const req = event.request;
  if (req?.headers) {
    for (const key of Object.keys(req.headers)) {
      if (SENSITIVE.test(key)) req.headers[key] = '[redacted]';
    }
  }
  if (req && 'data' in req) delete (req as { data?: unknown }).data;
  if (req?.cookies) req.cookies = { redacted: '[redacted]' };
  if (event.user?.email) event.user.email = '[redacted]';
  return event;
}

/**
 * True for unactionable service-worker noise from the next-pwa runtime. Three
 * transient browser/network conditions, none an app bug, all of which flood
 * Sentry:
 *
 *  1. "TypeError: Failed to fetch" (Chrome) / "TypeError: Load failed" (Safari)
 *     unhandled rejection thrown by `sw-entry.js` when its on-navigation
 *     prefetch loses the network (PROCUREMATE-WEB-4 / PM-233, Safari wording
 *     PROCUREMATE-WEB-G / PM-343). Identified by stack frame, since both
 *     messages are generic.
 *  2. "TypeError: Failed to register a ServiceWorker … An unknown error occurred
 *     when fetching the script" when the browser can't fetch `/sw.js` at
 *     registration time (PROCUREMATE-WEB-9 / PM-265). WebKit phrases the same
 *     condition as "Script https://…/sw.js load failed" (PROCUREMATE-WEB-11 /
 *     PM-436). Both arrive with NO stacktrace, so they're matched by their
 *     distinctive messages instead.
 *  3. "Error: Rejected" — workbox-window's own rejection when the browser
 *     refuses SW registration (crawlers like Googlebot, unsupported browsers),
 *     surfaced as an onunhandledrejection with workbox-window frames on the
 *     stack (PROCUREMATE-WEB-D / PM-321). Not a TypeError, and the message is
 *     generic, so it's gated on the SW-runtime stack.
 *  4. "Cannot read properties of undefined (reading 'waiting')" — the same
 *     refused-registration condition as (3), one step further along: workbox-window
 *     keeps the registration it never received and later dereferences
 *     `registration.waiting` while checking for a waiting worker
 *     (PROCUREMATE-WEB-S / PM-397). The message is a generic undefined-deref, so
 *     it is gated on BOTH the SW-runtime stack and the specific
 *     ServiceWorkerRegistration fields workbox reads.
 *
 * Deliberately narrow on every branch — a real app-code "Failed to fetch",
 * "Rejected", or undefined-deref (with app frames) still reports; only these
 * SW-runtime shapes are dropped.
 */
export function isServiceWorkerNoise(event: ErrorEvent): boolean {
  const ex = event.exception?.values?.[0];
  if (!ex) return false;
  const value = ex.value ?? '';
  const fromSwRuntime = (ex.stacktrace?.frames ?? []).some(
    (f: { filename?: string | null; abs_path?: string | null }) =>
      /next-pwa|sw-entry|workbox/i.test(f.filename ?? f.abs_path ?? ''),
  );

  // (3) workbox-window registration rejection — any error type, but only when
  // the workbox runtime is on the stack (never a real app "Rejected").
  if (/^rejected$/i.test(value.trim()) && fromSwRuntime) return true;

  // (1) & (2) are the next-pwa runtime's own TypeErrors.
  if (ex.type !== 'TypeError') return false;

  // (2) Registration failure — distinctive message, typically no frames.
  // Chrome names the API; WebKit names the script, so that branch is pinned to
  // the sw.js filename (a real app "Script … load failed" still reports).
  if (/failed to register a serviceworker/i.test(value)) return true;
  if (/^script .*\/sw\.js load failed$/i.test(value.trim())) return true;

  // (4) Absent-registration deref — only from the SW runtime, and only for the
  // registration fields workbox actually reads.
  if (fromSwRuntime && SW_REGISTRATION_DEREF.test(value)) return true;

  // (1) Prefetch failure — "Failed to fetch" (Chrome) or "Load failed"
  // (Safari) — only when the stack is the SW runtime.
  return /failed to fetch|load failed/i.test(value) && fromSwRuntime;
}

/**
 * An undefined-deref of a `ServiceWorkerRegistration` field, in either browser
 * phrasing: Chrome's "Cannot read properties of undefined (reading 'waiting')"
 * and WebKit's "undefined is not an object (evaluating 'e.fn.waiting')".
 *
 * Pinned to the four fields workbox-window reads off a registration so the
 * branch cannot swallow an unrelated undefined-deref that happens to occur
 * inside the bundle.
 */
const SW_REGISTRATION_DEREF =
  /(?:cannot read propert(?:y|ies) of undefined \(reading '(?:waiting|installing|active|scriptURL)'\))|(?:undefined is not an object \(evaluating '[^']*\.(?:waiting|installing|active|scriptURL)'\))/i;

/**
 * True for the `AbortError` Next.js raises when it cancels an in-flight RSC
 * fetch because the page is going away.
 *
 * The App Router registers a `pagehide` listener that calls
 * `abortController.abort()` on its server-response fetches
 * (`router-reducer/fetch-server-response.ts`). When a user navigates away,
 * closes the tab, or the browser backgrounds the page mid-fetch, the cancelled
 * body stream surfaces as `AbortError: BodyStreamBuffer was aborted`
 * (PROCUREMATE-WEB-T / PM-398). That is the framework doing exactly what it
 * should — there is no app bug to fix and no code change that would prevent it.
 *
 * Gated on BOTH the abort error type and the Next router frames: our own
 * `AbortController` uses (chat streaming, provider and image fetches) raise the same
 * error type from app frames, and a hang there IS actionable, so those still
 * report.
 */
export function isNavigationAbortNoise(event: ErrorEvent): boolean {
  const ex = event.exception?.values?.[0];
  if (!ex) return false;
  // Sentry records a DOMException's `name` as the exception type, so a browser
  // abort arrives as `AbortError` rather than `DOMException`.
  if (!/^abort(error)?$/i.test(ex.type ?? '')) return false;
  return (ex.stacktrace?.frames ?? []).some(
    (f: { filename?: string | null; abs_path?: string | null }) =>
      /router-reducer|fetch-server-response/i.test(f.filename ?? f.abs_path ?? ''),
  );
}

/**
 * True for the unattributable platform `NetworkError` that reaches Sentry from a
 * global browser handler with no stack frames at all (PM-509).
 *
 * "A network error occurred." is the DOM spec's own description for
 * `NetworkError`, so it is the browser talking, not us — and the doubled title,
 * `Error: NetworkError: A network error occurred.`, is a Sentry SDK signature
 * rather than something any code writes. Two SDK paths produce it byte for byte,
 * and the title alone cannot tell them apart:
 *
 *  1. A `DOMException` with no `stack` property. `eventFromUnknownInput` flattens
 *     it to `"<name>: <message>"` and calls `addExceptionTypeValue` WITHOUT a
 *     type, which `@sentry/core` defaults to the literal `'Error'` — so the real
 *     name ends up inside the value.
 *  2. A raw STRING with that text. The fallback tail does the same
 *     `addExceptionTypeValue(event, \`${exception}\`)` with no type.
 *
 * Either way `attachStacktrace` is off here, so `eventFromString` attaches no
 * frames: there is nothing to pin the event to a file, and no code change that
 * could prevent it. It also cannot be ours — `apps/web` makes ZERO
 * `XMLHttpRequest` calls, every client request is `fetch` (which rejects with a
 * `TypeError`, never a DOMException), the transfer/upload surfaces already
 * convert those into their own named errors, the one DOMException-capable API we
 * touch (`serviceWorker.register`) swallows its own rejection, and
 * `httpClientIntegration` is not enabled. Same family as the in-app-bridge
 * (PM-368) and service-worker (PM-233/265/321/343/397/436) noise already dropped.
 *
 * Two gates keep this far narrower than it looks, and both are load-bearing:
 *
 *  - NO frames. The `onerror` path pushes exactly one frame naming the script
 *    that raised it (`_enhanceEventWithInitialFrame`); THAT variant is
 *    diagnosable, so it must keep reporting. Only the frameless one is dropped.
 *  - Only the browser's own global handlers, which the SDK stamps as
 *    `auto.browser.global_handlers.*`. A deliberate `Sentry.captureException`
 *    from our code carries the default `generic` mechanism and is also frameless,
 *    so without this gate an app-originated report would be swallowed as noise.
 */
export function isPlatformNetworkNoise(event: ErrorEvent): boolean {
  const ex = event.exception?.values?.[0];
  if (!ex) return false;
  // The SDK's default type for both paths above; a real named error is not this.
  if (ex.type !== 'Error') return false;
  if ((ex.value ?? '').trim() !== 'NetworkError: A network error occurred.') return false;
  if (!(ex.mechanism?.type ?? '').startsWith('auto.browser.global_handlers.')) return false;
  return (ex.stacktrace?.frames ?? []).length === 0;
}

/**
 * True for the "window.webkit.messageHandlers is undefined" TypeError thrown by
 * Meta's in-app browsers (Instagram / Facebook on iOS). Those apps inject their
 * OWN tracking script into every page they render; it posts navigation/pagehide
 * events to the native app through the iOS WKWebView bridge
 * (`window.webkit.messageHandlers.<handler>.postMessage`). In a WebView where that
 * bridge isn't exposed, the injected `sendDataToNative` / `sendPageHideMessage`
 * code dereferences `window.webkit.messageHandlers` and throws — from THEIR
 * script, not ours: neither function name exists anywhere in this codebase
 * (PROCUREMATE-WEB-J / PM-368). It's unactionable third-party noise, so it's
 * dropped rather than paged on.
 *
 * Matched two ways because the wording is browser-specific and often minified:
 *  1. The `webkit.messageHandlers` property path in the message — the iOS
 *     Safari/WebKit phrasing is "undefined is not an object (evaluating
 *     'window.webkit.messageHandlers…')".
 *  2. The injected function names on the stack (`sendDataToNative`,
 *     `sendPageHideMessage`) — a fallback for the generic minified message.
 *
 * Narrow on purpose: our own `webkitSpeechRecognition` use is a different property
 * and is optional-chained, so a genuine app error never matches here.
 */
export function isInAppBridgeNoise(event: ErrorEvent): boolean {
  const ex = event.exception?.values?.[0];
  if (!ex) return false;
  if (/webkit\.messageHandlers/i.test(ex.value ?? '')) return true;
  return (ex.stacktrace?.frames ?? []).some((f: { function?: string | null }) =>
    /^(sendDataToNative|sendPageHideMessage)$/.test(f.function ?? ''),
  );
}

/**
 * True for Next.js's "Failed to find Server Action" error. Server-action ids are
 * hashes that rotate on every deploy, so a POST carrying a stale id — a client
 * on an older/newer deployment, or a bot replaying a captured id against
 * `/login` (PROCUREMATE-WEB-E / PM-328) — raises this server-side. It is
 * inherent to the framework and unactionable in app code (you cannot pin the id
 * across deploys), so it's dropped rather than paged on.
 *
 * https://nextjs.org/docs/messages/failed-to-find-server-action
 */
export function isServerActionNotFound(event: ErrorEvent): boolean {
  const value = event.exception?.values?.[0]?.value ?? '';
  return /failed to find server action/i.test(value);
}

// Minimal shape of a Sentry structured-log record (the `beforeSendLog` input).
// Typed locally so the scrub doesn't couple to the SDK's evolving Log type.
interface SentryLog {
  level: string;
  message?: string;
  attributes?: Record<string, unknown>;
}

/**
 * beforeSendLog hook: redact any log attribute whose key looks sensitive
 * (auth tokens, secrets) before the log envelope leaves the process. Same
 * allowlist as `scrubEvent`. Returns the (mutated) log so it still ships.
 */
export function scrubLog<T extends SentryLog>(log: T): T {
  if (log.attributes) {
    for (const key of Object.keys(log.attributes)) {
      if (SENSITIVE.test(key)) log.attributes[key] = '[redacted]';
    }
  }
  return log;
}

/** Depth cap: meta is log context, not a data structure worth walking forever. */
const MAX_SCRUB_DEPTH = 4;

/**
 * Sensitive-key pattern for LOG META, deliberately distinct from `SENSITIVE`.
 *
 * `SENSITIVE` is `^`-anchored, which is right for HTTP headers — a closed,
 * known vocabulary where `authorization` is always spelled that way. Log-meta
 * keys are whatever a developer typed, so the anchor let `apiKey`, `secret`,
 * `sessionToken`, `resetToken`, `webhookSecret` and `serviceRoleKey` through.
 * Unanchored here, and `email` is included: the previous comment on this
 * function claimed it stopped "an email or a token" leaking, and the email half
 * was simply not implemented — `scrubEvent` redacts `event.user.email`
 * explicitly precisely because the header pattern does not cover it.
 *
 * Over-redaction is the acceptable direction: an operator who cannot read one
 * field is a smaller problem than a bearer token in a third-party log drain.
 */
const SENSITIVE_META =
  /(authoriz|cookie|password|passwd|token|secret|api[_-]?key|apikey|service[_-]?role|credential|session[_-]?id|email|jwt|signature)/i;

/**
 * The one exception to `SENSITIVE_META`: usage counts the `llm usage` and camera
 * clip-read lines log by name. Every one contains `token`, so all of them were
 * written as "[redacted]" and no per-read count was ever readable (WS4-T4-FIX).
 *
 * Exact, case-sensitive names only, and only a count passes: a non-negative safe
 * integer, or null for "not reported". A string, object, array, boolean or any
 * other number under one of these names is still redacted, as is a count under
 * any other name (`token`, `access_token`, `reasoning_tokens`, `PROMPT_TOKENS`).
 */
const TOKEN_COUNT_KEYS: ReadonlySet<string> = new Set([
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'thinking_tokens',
  'max_tokens',
]);

function isTokenCount(key: string, value: unknown): boolean {
  if (!TOKEN_COUNT_KEYS.has(key)) return false;
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

/** What a value is replaced with when the scrubber cannot safely inspect it. */
const UNINSPECTABLE = '[unscrubbed: not a plain object]';
const TRUNCATED = '[truncated: max depth]';

/**
 * Redact sensitive keys from a `logger` meta object before it is written
 * ANYWHERE — stdout included.
 *
 * This exists because scrubbing used to live only in Sentry's `beforeSend` /
 * `beforeSendLog`, while `lib/logger.ts` wrote `JSON.stringify(entry)` to
 * `console.*` first. That meant a caller passing a token in `meta` leaked the
 * raw value into Vercel's log drain even though Sentry saw it redacted.
 * Scrubbing belongs at the logger, not at one of its two sinks.
 *
 * **Fails closed.** Every branch this walker cannot handle — past the depth cap,
 * a null-prototype object, a class instance — yields a placeholder rather than
 * the original value. An earlier revision returned the raw subtree at those
 * boundaries, which meant a secret nested five deep, or inside a
 * `Object.create(null)` header bag (the shape Node's `IncomingMessage.headers`
 * actually uses), passed through in the clear. A redaction primitive that gives
 * up must drop the data, not emit it.
 *
 * Returns a new object; the caller's `meta` is never mutated (callers may still
 * be holding it, and a logger must not have side effects on its arguments).
 */
export function scrubMeta(meta: Record<string, unknown>): Record<string, unknown> {
  return scrubObject(meta, 0);
}

/** Recursive core. `depth` is an implementation detail, kept off the public API. */
function scrubObject(meta: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (isTokenCount(key, value)) out[key] = value;
    else out[key] = SENSITIVE_META.test(key) ? '[redacted]' : scrubValue(value, depth);
  }
  return out;
}

function scrubValue(value: unknown, depth: number): unknown {
  if (depth >= MAX_SCRUB_DEPTH) return TRUNCATED;
  // Arrays are a container, not a semantic nesting level, so they do not consume
  // depth — otherwise `{a:[[[[{token}]]]]}` hit the cap far sooner than the
  // equivalent object nesting and truncated unpredictably.
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth));
  if (value === null || typeof value !== 'object') return value;

  // Errors are serialized by the logger only at the TOP level, so a nested one
  // arrives here intact; without this it fell through to the plain-object gate,
  // failed it, and JSON.stringify flattened it to `{}` — losing message and
  // stack silently, which is the opposite of what someone logging an error wants.
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }

  // Plain objects AND null-prototype objects. The latter matters: Node's
  // `IncomingMessage.headers` is `Object.create(null)`, so the one shape most
  // likely to carry an `authorization` header was the shape the old
  // `constructor === Object` check refused to enter.
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    return scrubObject(value as Record<string, unknown>, depth + 1);
  }

  // Class instances (Headers, Map, URL, a session object): walking them risks
  // tripping getters with side effects, so they are not inspected — and
  // therefore must not be emitted either.
  return UNINSPECTABLE;
}
