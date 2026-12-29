// Resilience for Supabase reads that fail for reasons that have nothing to do
// with the query.
//
// Two distinct transient classes land here, both of which self-heal in seconds:
//
// 1. PostgREST's schema-cache reload window. Right after a deploy or migration,
//    PostgREST briefly reloads its schema cache. During that window an embedded-
//    relationship select (e.g. inventory_items with rooms→locations) answers with
//    an error instead of data — PGRST200 "Could not find a relationship … in the
//    schema cache" (or PGRST205 for a table). A read that throws here surfaces as
//    a 500 across every affected surface at once (Buy board, Move tab, dashboard
//    Room-issues, every verdict), and on the auth embed as a 401 for the whole app.
//
// 2. A transport/gateway failure reaching Supabase at all — "upstream connect
//    error or disconnect/reset before headers", "delayed connect error: 111",
//    socket resets, DNS blips. The query never ran. This is what took out the
//    helper-health cron (PM-422): three parallel reads, one transient gateway
//    reset, and the whole run died unhandled.
//
// Retrying with a short backoff turns both into a hiccup instead of an outage.
// ONLY these two classes are retried — every other error (including a genuine
// PGRST116 no-row, or a permission failure) returns immediately so real problems
// aren't masked or delayed.
//
// CONTRACT: `run` MUST rebuild the query on each call — a Supabase query builder
// executes once, so pass a thunk:
//   withTransientRetry(() => sb.from('x').select('…').eq('organization_id', org))
//
// Only wrap operations that are safe to repeat. Every current caller is a read.
// A transport failure gives no proof the write did NOT land, so do not reach for
// this on a mutation without an idempotency key.

export interface PostgrestLikeError {
  code?: string | null;
  // `string` (not `string | null`) so callers can keep `throw new Error(error.message)`
  // — a Supabase PostgrestError.message is always a string.
  message?: string;
}

// Discriminated union mirroring Supabase's PostgrestResponse: exactly one of
// data/error is non-null. The success arm carries the rows; the failure arm
// carries the error and `data: null`. Keeping the correlation lets callers
// narrow `data` to T after `if (result.error) throw`, and forbids the impossible
// {data, error} / {null, null} states a flat type would admit.
export type PostgrestLikeResult<T> =
  { data: T; error: null } | { data: null; error: PostgrestLikeError };

// PGRST200 = relationship not found in schema cache; PGRST205 = table not found
// in schema cache. Both are the reload-window signal. The message check is a
// belt-and-suspenders fallback for clients/versions that don't surface the code.
const SCHEMA_CACHE_CODES = new Set(['PGRST200', 'PGRST205']);

export function isSchemaCacheError(error: PostgrestLikeError | null | undefined): boolean {
  if (!error) return false;
  if (error.code && SCHEMA_CACHE_CODES.has(error.code)) return true;
  return (error.message ?? '').toLowerCase().includes('schema cache');
}

// Substrings of failures that happen BELOW PostgREST — the request never reached
// a database. Envoy's wording ("upstream connect error…", "delayed connect
// error: 111" = ECONNREFUSED) plus the Node/undici fetch-layer equivalents.
// Deliberately specific: each names a transport fault, so none of them can match
// a legitimate query error such as a constraint violation or a failed RLS check.
const TRANSIENT_UPSTREAM_FRAGMENTS = [
  'upstream connect error',
  'disconnect/reset before headers',
  'delayed connect error',
  'connection reset',
  'connection refused',
  'socket hang up',
  'fetch failed',
  'econnreset',
  'econnrefused',
  'etimedout',
  'eai_again',
];

export function isTransientUpstreamError(error: PostgrestLikeError | null | undefined): boolean {
  if (!error) return false;
  const message = (error.message ?? '').toLowerCase();
  if (!message) return false;
  return TRANSIENT_UPSTREAM_FRAGMENTS.some((fragment) => message.includes(fragment));
}

/** Every error class this module is willing to retry. */
export function isRetryableSupabaseError(error: PostgrestLikeError | null | undefined): boolean {
  return isSchemaCacheError(error) || isTransientUpstreamError(error);
}

type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withTransientRetry<T>(
  run: () => PromiseLike<PostgrestLikeResult<T>>,
  opts: { delaysMs?: number[]; sleep?: Sleep } = {},
): Promise<PostgrestLikeResult<T>> {
  const delaysMs = opts.delaysMs ?? [150, 400];
  const sleep = opts.sleep ?? defaultSleep;

  let result = await run();
  for (
    let attempt = 0;
    attempt < delaysMs.length && isRetryableSupabaseError(result.error);
    attempt += 1
  ) {
    await sleep(delaysMs[attempt] ?? 0);
    result = await run();
  }
  return result;
}
