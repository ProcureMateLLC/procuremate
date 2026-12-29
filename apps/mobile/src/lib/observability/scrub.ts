/**
 * Privacy filter for native crash reports.
 *
 * ProcureMate runs in facilities where a camera frame can incidentally capture
 * residents and staff, so nothing that identifies a person, locates a captured
 * file on the device, or authorizes a request may leave the handset inside a
 * crash report. This module is pure and Sentry-free so the rules are unit
 * tested rather than trusted.
 */

const SENSITIVE_KEY =
  /(authoriz|cookie|password|passwd|token|secret|api[_-]?key|apikey|credential|session[_-]?id|email|jwt|signature|anon[_-]?key)/i;

// On-device file locations: an app-private capture path, a photo-library asset,
// or any absolute container path. These point at image bytes, so they are
// replaced wholesale rather than trimmed.
const DEVICE_PATH =
  /(file:\/\/\S*|ph:\/\/\S*|content:\/\/\S*|\/var\/mobile\/\S*|\/data\/user\/\d+\/\S*|\/storage\/emulated\/\S*)/gi;

const BEARER = /\bBearer\s+[\w-]+\.[\w-]+\.[\w-]+/gi;
const EMAIL = /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g;

const REDACTED = '[redacted]';
const MAX_DEPTH = 4;
// Sentry infers an omitted IP from the transport. Its documented neutral value
// suppresses that inference; a redaction string is not an IP override.
export const DISABLED_DIAGNOSTIC_IP = '0.0.0.0';

/** Minimal structural shape; avoids coupling the rules to a Sentry version. */
export interface ScrubbableEvent {
  user?: { id?: string; email?: string; ip_address?: string } | undefined;
  message?: string | undefined;
  extra?: Record<string, unknown> | undefined;
  contexts?: Record<string, unknown> | undefined;
  tags?: Record<string, unknown> | undefined;
  breadcrumbs?: { message?: string; data?: Record<string, unknown> }[] | undefined;
  request?:
    | {
        url?: string;
        headers?: Record<string, unknown>;
        data?: unknown;
        cookies?: unknown;
        query_string?: unknown;
      }
    | undefined;
  exception?: { values?: { value?: string }[] } | undefined;
  transaction?: string | undefined;
  spans?:
    | { description?: string; data?: Record<string, unknown>; tags?: Record<string, unknown> }[]
    | undefined;
}

/** Redacts device paths, bearer tokens and addresses out of free text. */
export function scrubText(value: string): string {
  return (
    value
      .replace(DEVICE_PATH, '[redacted path]')
      .replace(BEARER, `Bearer ${REDACTED}`)
      .replace(EMAIL, REDACTED)
      // Signed uploads and OAuth returns carry secrets in URL parameters, even
      // when the enclosing diagnostic key is simply "url" or "description".
      .replace(/\b(?:https?|procuremate):\/\/[^\s<>"']+/gi, (rawUrl) => {
        try {
          const url = new URL(rawUrl);
          url.username = '';
          url.password = '';
          url.search = '';
          url.hash = '';
          return url.toString();
        } catch {
          return '[redacted URL]';
        }
      })
  );
}

function scrubValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (depth >= MAX_DEPTH) return '[truncated: max depth]';
  if (Array.isArray(value)) return value.map((entry) => scrubValue(entry, depth + 1));
  if (typeof value === 'object' && value !== null) {
    return scrubRecord(value as Record<string, unknown>, depth + 1);
  }
  return value;
}

function scrubRecord(record: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    result[key] = SENSITIVE_KEY.test(key) ? REDACTED : scrubValue(value, depth);
  }
  return result;
}

/**
 * Applies every rule to one event. The user id is deliberately kept so crashes
 * still group per person for support; the address is not.
 */
export function scrubNativeEvent<Event extends ScrubbableEvent>(event: Event): Event {
  const scrubbed: ScrubbableEvent = { ...event };

  scrubbed.user = {
    ...(scrubbed.user?.id === undefined ? {} : { id: scrubbed.user.id }),
    ...(scrubbed.user?.email === undefined ? {} : { email: REDACTED }),
    ip_address: DISABLED_DIAGNOSTIC_IP,
  };
  if (typeof scrubbed.message === 'string') scrubbed.message = scrubText(scrubbed.message);
  if (scrubbed.extra) scrubbed.extra = scrubRecord(scrubbed.extra);
  if (scrubbed.contexts) scrubbed.contexts = scrubRecord(scrubbed.contexts);
  if (scrubbed.tags) scrubbed.tags = scrubRecord(scrubbed.tags);
  if (scrubbed.request) {
    scrubbed.request = {
      ...scrubbed.request,
      data: undefined,
      cookies: undefined,
      query_string: undefined,
      ...(scrubbed.request.url === undefined ? {} : { url: scrubText(scrubbed.request.url) }),
      ...(scrubbed.request.headers === undefined
        ? {}
        : { headers: scrubRecord(scrubbed.request.headers) }),
    };
  }
  if (scrubbed.exception?.values) {
    scrubbed.exception = {
      ...scrubbed.exception,
      values: scrubbed.exception.values.map((exception) => ({
        ...exception,
        ...(exception.value === undefined ? {} : { value: scrubText(exception.value) }),
      })),
    };
  }
  if (scrubbed.transaction !== undefined) scrubbed.transaction = scrubText(scrubbed.transaction);
  if (scrubbed.spans) {
    scrubbed.spans = scrubbed.spans.map((span) => ({
      ...span,
      ...(span.description === undefined ? {} : { description: scrubText(span.description) }),
      ...(span.data === undefined ? {} : { data: scrubRecord(span.data) }),
      ...(span.tags === undefined ? {} : { tags: scrubRecord(span.tags) }),
    }));
  }
  if (scrubbed.breadcrumbs) {
    scrubbed.breadcrumbs = scrubbed.breadcrumbs.map((crumb) => ({
      ...crumb,
      ...(crumb.message === undefined ? {} : { message: scrubText(crumb.message) }),
      ...(crumb.data === undefined ? {} : { data: scrubRecord(crumb.data) }),
    }));
  }

  return scrubbed as Event;
}
