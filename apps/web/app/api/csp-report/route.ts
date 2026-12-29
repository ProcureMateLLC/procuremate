import { type NextRequest, NextResponse } from 'next/server';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

/**
 * CSP violation collector. The browser POSTs here (report-uri / report-to in the
 * Content-Security-Policy header) whenever a directive is violated, so CSP
 * breakage in production is visible instead of silent. Unauthenticated by design
 * (the browser sends it), rate-limited per IP, and always 204 — a report must
 * never surface an error to the page.
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(rateLimiters.webhook, getClientIp(req));
  if (limited) return limited;

  try {
    const raw = (await req.json()) as unknown;
    // report-uri sends { "csp-report": {...} }; report-to sends [{ body: {...} }].
    const reports = Array.isArray(raw)
      ? raw.map((r) => (r as { body?: unknown }).body ?? r)
      : [(raw as { 'csp-report'?: unknown })['csp-report'] ?? raw];
    for (const report of reports) {
      const r = (report ?? {}) as Record<string, unknown>;
      logger.warn('csp_violation', {
        directive: r['effective-directive'] ?? r['violated-directive'] ?? r.effectiveDirective,
        blockedUri: r['blocked-uri'] ?? r.blockedURL,
        documentUri: r['document-uri'] ?? r.documentURL,
      });
    }
  } catch {
    // Malformed report body — ignore; collection must never throw.
  }

  return new NextResponse(null, { status: 204 });
}
