import { NextResponse } from 'next/server';

/**
 * CSRF guard for state-changing, cookie-setting POST routes (the auth routes).
 *
 * Browsers always send an `Origin` header on cross-origin POSTs — including
 * cross-site form submits (even `enctype=text/plain`, the trick that smuggles
 * JSON past `req.json()`). A strict same-host check therefore blocks login-CSRF
 * (an attacker forging a sign-in to log a victim into the attacker's account)
 * while legitimate same-origin requests pass untouched.
 *
 * Policy:
 *   - `Origin` present → its host MUST equal the request host. A literal
 *     `Origin: null` (sandboxed iframe / opaque origin) is rejected.
 *   - No `Origin` → fall back to `Referer`; reject only if it's a different host.
 *   - Neither present → allow. That's a non-browser client (curl, server-to-
 *     server), which is not the CSRF vector; the browser always sends one.
 */
function hostOf(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).host; // hostname[:port]
  } catch {
    return null;
  }
}

function selfHost(req: Request): string | null {
  return req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? null;
}

function forbidden(): NextResponse {
  return NextResponse.json(
    { ok: false, error: { message: 'Cross-origin request rejected', code: 'csrf' } },
    { status: 403 },
  );
}

/** Returns a 403 response if the request looks cross-origin, else null. */
export function assertSameOrigin(req: Request): NextResponse | null {
  const self = selfHost(req);
  const rawOrigin = req.headers.get('origin');

  if (rawOrigin !== null) {
    const originHost = hostOf(rawOrigin);
    // Unparseable (e.g. "null" from a sandboxed iframe) or mismatched host.
    if (originHost === null || (self !== null && originHost !== self)) return forbidden();
    return null;
  }

  const refererHost = hostOf(req.headers.get('referer'));
  if (refererHost !== null && self !== null && refererHost !== self) return forbidden();
  return null;
}
