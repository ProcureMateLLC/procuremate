/**
 * Resolve a user-supplied post-auth redirect target to a SAME-ORIGIN relative
 * path, or fall back to `/dashboard`. Single source of truth for both the client
 * login form (`window.location.href = next`) and the server OAuth callback
 * (`${origin}${next}`).
 *
 * Parsing with the URL constructor and comparing origins matches exactly how the
 * browser resolves a navigation, so it is immune to the control-char smuggling
 * that defeats string-prefix checks: browsers strip tab/LF/CR (0x09/0x0A/0x0D)
 * from URLs BEFORE parsing, so `next=/%09/evil.com` passes a `startsWith('//')`
 * test but collapses to `//evil.com` → off-origin (open redirect, post-login
 * phishing). Anything that resolves off-origin — protocol-relative (`//host`),
 * absolute (`https://host`), or backslash/tab/newline tricks — is rejected.
 *
 * NEVER validate redirect targets with `startsWith`/regex prefix checks. Parse.
 *
 * @param raw  the untrusted `redirect`/`next` param value
 * @param base origin to resolve against. Defaults to a fixed sentinel so it is
 *             SSR-safe on the client (no `window`); the server passes the real
 *             request origin. Either way only the relative path is returned, so
 *             the sentinel never leaks into the result.
 */
export function safeRedirectPath(
  raw: string | null | undefined,
  base = 'http://localhost',
): string {
  if (!raw) return '/dashboard';
  let baseOrigin: string;
  try {
    baseOrigin = new URL(base).origin;
  } catch {
    baseOrigin = 'http://localhost';
  }
  try {
    const u = new URL(raw, baseOrigin);
    if (u.origin !== baseOrigin) return '/dashboard';
    const path = `${u.pathname}${u.search}${u.hash}`;
    // Callers resolve this relative path again. Dot-segment normalization can
    // produce //host even though the first parse had the correct origin.
    if (new URL(path, baseOrigin).origin !== baseOrigin) return '/dashboard';
    return path;
  } catch {
    return '/dashboard';
  }
}
