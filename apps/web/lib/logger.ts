/**
 * Structured JSON logger for server-side use.
 *
 * Vercel and Railway both ingest stdout as JSON when each line is a valid
 * JSON object — that means you can grep by field (`level:error`,
 * `organization_id:abc`) inside their log viewers. Use this rather than
 * raw `console.log` so logs are searchable.
 *
 * Client-side code should keep using `console.warn` / `console.error` for
 * dev visibility; this module is for `apps/web/app/api/**`, server
 * actions, and `apps/web/lib/**`.
 */

/* eslint-disable no-console */

import * as Sentry from '@sentry/nextjs';
import { scrubMeta } from '@/lib/observability/scrub';
import { getRequestId } from '@/lib/observability/request-context';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface AlertOptions {
  fingerprint?: string[];
}

interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: string;
  env: string;
  [key: string]: unknown;
}

function serializeError(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
      ...(value.cause !== undefined ? { cause: serializeError(value.cause) } : {}),
    };
  }
  return value;
}

/**
 * Trace correlation, added to every line with no call site passing anything.
 *
 * The audit's finding was that nothing tied a log line to the request that
 * produced it. Sentry's Next.js instrumentation already establishes a trace per
 * request, so reading it here correlates every line of one request AND links
 * them to the Sentry issue and trace — without threading an id through 136
 * handlers, which is the version of this that never gets finished.
 *
 * The `x-request-id` header (middleware) is the complement: it survives Sentry
 * being disabled and is visible to the caller. This is the automatic half.
 *
 * Returns `{}` on any failure. Telemetry enrichment must never break a log line,
 * and `getTraceData()` throws if the SDK is uninitialised — which is the normal
 * state in unit tests and in local dev without a DSN.
 */
function traceContext(): Record<string, string> {
  try {
    const data = Sentry.getTraceData();
    const sentryTrace = data['sentry-trace'];
    if (typeof sentryTrace !== 'string' || sentryTrace.length === 0) return {};
    // Format is `<32-hex traceId>-<16-hex spanId>[-<sampled flag>]`.
    const [traceId, spanId] = sentryTrace.split('-');
    return {
      ...(traceId ? { trace_id: traceId } : {}),
      ...(spanId ? { span_id: spanId } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * The `x-request-id` for this request, when one was established.
 *
 * Complements `traceContext()`: that one needs Sentry to be up, this one does
 * not, and this is the id the caller already has (it comes back on the response
 * header). Empty outside a request — cron ticks and boot-time lines have no
 * correlation to claim, and inventing one would be worse than omitting it.
 */
function requestContext(): Record<string, string> {
  const requestId = getRequestId();
  return requestId ? { request_id: requestId } : {};
}

function emit(level: LogLevel, message: string, meta: Record<string, unknown> = {}): void {
  const serialized: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    serialized[k] = v instanceof Error ? serializeError(v) : v;
  }
  // Redact BEFORE either sink. Sentry's beforeSendLog scrubs its own copy, but
  // stdout below is read by Vercel's log drain and had no scrubbing at all —
  // a caller passing a token in meta leaked the raw value there.
  const normalizedMeta = scrubMeta(serialized);

  const entry: LogEntry = {
    level,
    message,
    timestamp: new Date().toISOString(),
    env: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'unknown',
    // Spread BEFORE meta so an explicit `trace_id` in a call site's meta wins —
    // the agent ingestion path relays an upstream trace and should not have it
    // silently overwritten by this process's own.
    ...traceContext(),
    // The client-visible half of the same correlation, and the only one that
    // survives Sentry being disabled. Same precedence rule as trace_id above:
    // a relayed upstream id passed in meta wins over this request's own.
    ...requestContext(),
    ...normalizedMeta,
  };

  // JSON.stringify throws on circular structures and BigInt. Unguarded, a
  // `logger.error('upload failed', { req })` inside a catch block would throw a
  // serialization error and destroy the original one — the logger becoming the
  // outage. The Sentry mirror below was already fail-open; the sink that
  // actually matters was not. Degrade to level+message rather than lose the line.
  let line: string;
  try {
    line = JSON.stringify(entry);
  } catch {
    line = JSON.stringify({
      level,
      message,
      timestamp: entry.timestamp,
      env: entry.env,
      meta_error: 'meta could not be serialized (circular or BigInt); fields dropped',
    });
  }
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);

  // Mirror to Sentry Logs so logs are searchable + trace-correlated alongside
  // errors. Server-only (the SDK's logger is for Node/edge); `debug` stays in
  // stdout to keep Sentry log volume low. No-op when Sentry/enableLogs is off;
  // fail-open so telemetry never breaks a request.
  //
  // `request_id` has to be passed explicitly. This mirror forwarded
  // `normalizedMeta` alone, so the correlation id reached stdout and stopped
  // there: Sentry Logs had no field to filter on, and "here is my request id"
  // was only answerable by finding the error event that carries it as a tag and
  // pivoting to that trace. Two hops for the one question support actually asks.
  // Same precedence as the stdout entry above — an explicit meta value wins.
  if (typeof window === 'undefined' && level !== 'debug') {
    try {
      Sentry.logger[level](message, { ...requestContext(), ...normalizedMeta });
    } catch {
      // swallow — never let telemetry break the caller
    }
  }
}

/**
 * Escalate to a Sentry ISSUE, not just a Sentry Log.
 *
 * This is the whole reason `alert` exists. `emit` mirrors to `Sentry.logger[…]`,
 * which writes a Log — searchable and trace-correlated, but it does NOT create
 * an issue, and this project's alert rules fire on issue lifecycle events
 *. So `logger.error` reaches a dashboard nobody is watching
 * at 04:00, and "we log it loudly so somebody knows" was not true of anything.
 *
 * Fail-open like every other telemetry path here: never break the caller.
 */
function captureIssue(
  message: string,
  meta: Record<string, unknown>,
  options?: AlertOptions,
): void {
  if (typeof window !== 'undefined') return;
  try {
    const serialized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(meta)) {
      serialized[k] = v instanceof Error ? serializeError(v) : v;
    }
    Sentry.captureMessage(message, {
      level: 'error',
      ...(options?.fingerprint ? { fingerprint: options.fingerprint } : {}),
      // Same scrubbing as the stdout sink — an issue is just another place a
      // token passed in meta would otherwise land in the clear.
      extra: { ...requestContext(), ...scrubMeta(serialized) },
    });
  } catch {
    // swallow — telemetry must never break the caller
  }
}

export const logger = {
  debug: (message: string, meta?: Record<string, unknown>) => emit('debug', message, meta),
  info: (message: string, meta?: Record<string, unknown>) => emit('info', message, meta),
  warn: (message: string, meta?: Record<string, unknown>) => emit('warn', message, meta),
  error: (message: string, meta?: Record<string, unknown>) => emit('error', message, meta),
  /**
   * Something a human needs to act on, tonight — a broken legal commitment, a
   * customer who cannot be reached, a site that has gone dark with nobody told.
   *
   * Identical stdout line to `error`, PLUS a Sentry issue so the existing alert
   * rules actually fire. Deliberately NOT the default for `error`: flipping
   * every one of the ~140 `logger.error` call sites into an issue is a volume
   * and cost decision, and an alert that fires constantly is one nobody reads.
   * Reach for this only where staying silent is worse than being woken up.
   */
  alert: (message: string, meta?: Record<string, unknown>, options?: AlertOptions) => {
    emit('error', message, meta);
    captureIssue(message, meta ?? {}, options);
  },
};
