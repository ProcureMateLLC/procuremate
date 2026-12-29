/**
 * The one http(s) allowlist for externally-sourced product/vendor URLs
 * (PM-286). Offer/rec URLs come from LLM + web research and vendor rows, so
 * every href/src/window.open that renders them must pass through here — blocks
 * javascript:/data: URI XSS and host-smuggling variants. Previously this lived
 * as four near-identical private copies (unified-card, recommendation-card,
 * vendor-image-options, past-orders-tab); this module replaces all of them.
 */

/** Pass through an absolute http(s) URL; anything else (including null) → null. */
export function safeHttpUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  if (/[\\\u0000-\u0020\u007f]/.test(url)) return null;
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password || parsed.hostname.length === 0) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Vendor websites are stored scheme-less ("amazon.com"). Normalize to an
 * absolute http(s) URL and validate it through the URL parser so the href can
 * never navigate off to an attacker-controlled host.
 */
export function safeVendorWebsite(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  // Protocol-relative (//host) or backslash variant (\\host, treated as // by
  // browsers) would navigate to an attacker host — reject before normalizing.
  if (trimmed.startsWith('//') || trimmed.startsWith('\\')) return null;
  // Reject any non-http(s) explicit scheme (javascript:, data:, …).
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return null;
  // Bare domains become https; everything is then validated by the URL parser.
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    // Embedded credentials (`amazon.com@evil.com`) silently move the real host.
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
