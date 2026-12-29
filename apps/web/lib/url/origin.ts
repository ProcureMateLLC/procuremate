/**
 * Determine the public origin of an incoming request.
 *
 * Order of precedence:
 *   1. x-forwarded-proto + x-forwarded-host (set by Vercel/Cloudflare/etc)
 *   2. host header (with https unless host is localhost)
 *   3. NEXT_PUBLIC_APP_URL env var
 *
 * This avoids the trap where a stale or wrong NEXT_PUBLIC_APP_URL produces
 * broken invite/share links — the actual deployed origin normally wins.
 *
 * EXCEPTION — never build a public URL from a `*.vercel.app` deployment host.
 * Production deployment URLs sit behind Vercel Deployment Protection, so a
 * redirect that lands there (a Stripe `success_url`, an auth callback, an invite
 * link) shows the visitor a Vercel "No account for this email" login wall instead
 * of the app. When the request host is a deployment domain we skip it and use the
 * canonical `NEXT_PUBLIC_APP_URL` (the public custom domain) instead. On preview
 * deployments there is no custom domain and NEXT_PUBLIC_APP_URL is unset, so the
 * vercel.app host is kept as a last resort rather than falling back to localhost.
 */
export function getRequestOrigin(req: Request): string {
  const h = req.headers;
  const canonical = process.env.NEXT_PUBLIC_APP_URL;

  // A deployment host is only safe to use when we have no canonical domain to
  // prefer (i.e. previews). Otherwise it would leak the protected vercel.app URL.
  const usableHost = (host: string | null): host is string =>
    !!host && !(host.endsWith('.vercel.app') && !!canonical);

  const xfHost = h.get('x-forwarded-host');
  if (usableHost(xfHost)) {
    const proto = h.get('x-forwarded-proto') ?? (xfHost.startsWith('localhost') ? 'http' : 'https');
    return `${proto}://${xfHost}`;
  }
  const host = h.get('host');
  if (usableHost(host)) {
    const proto = host.startsWith('localhost') ? 'http' : 'https';
    return `${proto}://${host}`;
  }
  return canonical ?? 'http://localhost:3000';
}

/**
 * Canonical origin for FIRST-PARTY, security-relevant redirect targets — Stripe
 * `success_url`/`cancel_url`/`return_url` and the portal return URL. Prefers
 * `NEXT_PUBLIC_APP_URL` whenever it is set, so a spoofed `Host`/`X-Forwarded-Host`
 * can never point a payment redirect at an attacker origin (PR #398 closed only the
 * `*.vercel.app` case; this closes the general one). Falls back to the request origin
 * on previews where no canonical domain exists. Use this — NOT `getRequestOrigin` —
 * for redirect targets; keep `getRequestOrigin` for invite/share links where the
 * live deployed origin should win over a possibly-stale env var.
 */
export function getCanonicalOrigin(req: Request): string {
  return process.env.NEXT_PUBLIC_APP_URL ?? getRequestOrigin(req);
}
