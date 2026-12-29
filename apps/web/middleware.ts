import { NextResponse, type NextRequest } from 'next/server';
import { updateSession } from '@/lib/supabase/middleware';
import { bodyLimitForRequest, exceedsBodyLimit, isUploadPath } from '@/lib/api/body-limit';
import { logger } from '@/lib/logger';
import { REQUEST_ID_HEADER, readOrCreateRequestId } from '@/lib/observability/request-id';
import { MOBILE_API_VERSION, MOBILE_API_VERSION_HEADER } from '@procuremate/shared-types';

/**
 * One message for every /api refusal made here, told apart by `code`. Nothing
 * past middleware runs for these requests, so without this line a refused
 * caller is invisible: every reach clip got a 413 here for weeks and the
 * recognizer simply looked idle (#923).
 *
 * The logger runs on the Edge runtime (its `node:async_hooks` import is one
 * Next polyfills there), but no request context exists yet, so `request_id` is
 * passed explicitly. Only the path is logged, never the query string, a header
 * value or a body.
 */
const REFUSED_IN_MIDDLEWARE = 'api request refused in middleware';

/** The phone's contract version is a small integer; anything else stays out of the log. */
const PLAIN_VERSION = /^\d{1,6}$/;

export async function middleware(request: NextRequest) {
  // Correlation id for every /api request: reuse a safe inbound one (so the
  // on-site agent can correlate its logs with ours) or mint one. Set on BOTH
  // the forwarded request — so a handler can read it via
  // `req.headers.get('x-request-id')` — and the response, so the caller and
  // Vercel's request log can be tied to the same id.
  const requestId = readOrCreateRequestId(request.headers);

  // For /api/*, do a cheap, header-only body-size guard and nothing else — route
  // handlers authenticate themselves (running getUser() here doubled auth
  // round-trips, which is why /api skips updateSession).
  const path = request.nextUrl.pathname;
  if (path.startsWith('/api/')) {
    const mobileVersion = request.headers.get(MOBILE_API_VERSION_HEADER);
    if (mobileVersion !== null && mobileVersion !== String(MOBILE_API_VERSION)) {
      // A handheld on another contract is refused on every route it calls.
      logger.warn(REFUSED_IN_MIDDLEWARE, {
        subsystem: 'web:middleware',
        code: 'mobile_version',
        method: request.method,
        path,
        client_version: PLAIN_VERSION.test(mobileVersion) ? mobileVersion : null,
        server_version: MOBILE_API_VERSION,
        request_id: requestId,
      });
      return NextResponse.json(
        {
          ok: false,
          error: {
            message: 'Update ProcureMate to continue',
            code: 'mobile_version',
          },
        },
        { status: 409, headers: { [REQUEST_ID_HEADER]: requestId } },
      );
    }

    const contentType = request.headers.get('content-type');
    const contentLength = request.headers.get('content-length');
    if (exceedsBodyLimit({ method: request.method, pathname: path, contentType, contentLength })) {
      // The declared size and the limit it broke are the whole diagnosis: a
      // route that should be on the upload tier shows `upload_path: false`.
      logger.warn(REFUSED_IN_MIDDLEWARE, {
        subsystem: 'web:middleware',
        code: 'payload_too_large',
        method: request.method,
        path,
        content_length: Number(contentLength),
        limit: bodyLimitForRequest(path, contentType),
        upload_path: isUploadPath(path),
        request_id: requestId,
      });
      // The rejection is itself a request worth correlating — a client chasing a
      // 413 needs the same id the log line carries.
      return NextResponse.json(
        { ok: false, error: { message: 'Request body too large', code: 'payload_too_large' } },
        { status: 413, headers: { [REQUEST_ID_HEADER]: requestId } },
      );
    }

    const forwarded = new Headers(request.headers);
    forwarded.set(REQUEST_ID_HEADER, requestId);
    const res = NextResponse.next({ request: { headers: forwarded } });
    res.headers.set(REQUEST_ID_HEADER, requestId);
    return res;
  }

  // Pass the id through so updateSession's own NextResponse.next() calls carry
  // it on the FORWARDED request. Without this the page branch forwarded the
  // original headers, so requireSession read the raw inbound value (bypassing
  // validation) or nothing at all, while the response advertised a uuid — the
  // two halves disagreed, which is worse than either failing alone.
  const res = await updateSession(request, requestId);
  res.headers.set(REQUEST_ID_HEADER, requestId);
  return res;
}

export const config = {
  // /api is now matched (for the body-size guard only); static assets stay
  // excluded. `monitoring` is the Sentry tunnel route (next.config.js
  // tunnelRoute) — it must bypass middleware so browser events reach Sentry.
  //
  // The static-asset extensions include `js`/`json`/fonts so the PWA service
  // worker (`/sw.js`, `/workbox-*.js`) and `/manifest.json` no longer run through
  // the Supabase `getUser()` round-trip on every fetch — that extra hop was making
  // the SW script request intermittently fail with a register AbortError (PM-243).
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|monitoring|.*\\.(?:svg|png|jpg|jpeg|gif|webp|js|mjs|css|woff|woff2|ttf|otf|ico|json|map)$).*)',
  ],
};
