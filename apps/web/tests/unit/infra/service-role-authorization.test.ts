import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * Every RLS-bypassing route must establish who is calling it.
 *
 * `createServiceRoleClient` bypasses Row Level Security, so on those routes the
 * database will not scope anything for you — the handler is the only thing
 * standing between one tenant and another's rows. 51 routes under `app/api`
 * import it, and they authorize NINE different ways: a session, an agent token,
 * a cron secret, three different webhook-signature verifiers, an invite token,
 * an unsubscribe HMAC, and a pairing token hash.
 *
 * Nothing enumerated which route used which. That is the actual risk: a new
 * service-role route that authenticates NOTHING is textually indistinguishable
 * from the fifty that do, and reviewing it means knowing all nine conventions
 * by heart. The ESLint `no-restricted-imports` rule (added in #466) makes the
 * bypass *visible* in review; this makes an unauthorized bypass *fail*.
 *
 * Deliberately a source-text sweep rather than per-route unit tests. The audit
 * of the last 30 fix commits found the recurring defect was arg-blind mocks —
 * dropping `.eq('organization_id', …)` left tests green — so a guard built from
 * the same mocks would inherit the blind spot it exists to close. Reading the
 * artifact is the shape this repo has already converged on independently:
 * `lib/uploads/__tests__/limits.test.ts` (route sources), `report-bug-button`
 * (instrumentation-client.ts), `lib/tour/__tests__/steps.test.ts` (anchors).
 *
 * What this does NOT claim: that a listed mechanism is correctly *implemented*,
 * or that the route scopes to the right tenant. It asserts only that some
 * recognized caller-identity check is present. Row-level proof lives in
 * `supabase/tests/rls_tenant_*.test.sql`.
 */

const API_DIR = resolve(process.cwd(), 'app/api');

/** Matches either import path; the ESLint rule forces the `/service` one. */
const SERVICE_ROLE = /createServiceRoleClient|@\/lib\/supabase\/service/;

/**
 * Recognized ways a service-role route establishes its caller.
 *
 * Each entry is a real mechanism in use today, not a wish list. Adding one here
 * is how you widen the rule — and because it is a diff, widening it is a
 * reviewable act rather than a silent gap (the pattern `scripts/audit-check.mjs`
 * uses for accepted vulnerabilities).
 */
const MECHANISMS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  // A signed-in user: either the session helper or the cookie-bound client
  // (onboarding/confirm constructs the RLS client directly alongside the
  // service-role one, so matching only getSession would miss it).
  { name: 'session', pattern: /getSession|requireSession|@\/lib\/supabase\/server/ },
  // On-site agent bearer token.
  { name: 'agent-token', pattern: /authenticateAgent/ },
  // Agent pairing bootstrap — runs before a token exists, keyed by token hash.
  { name: 'pairing-token-hash', pattern: /token_hash/ },
  // Vercel cron invocation.
  { name: 'cron-secret', pattern: /CRON_SECRET|requireCronSecret/ },
  // Webhook signature verification (Stripe, Resend, Zinc and Square).
  // Square's raw-body HMAC is exercised by its route negative tests and the
  // owned browser flow; this merely registers that actual identity mechanism.
  {
    name: 'signature',
    pattern:
      /constructEvent|createHmac|timingSafeEqual|verifyZincSignature|verifySquareSignature\s*\(/,
  },
  // Unguessable single-purpose tokens.
  { name: 'signed-token', pattern: /verifyUnsubscribeToken/ },
  { name: 'opaque-token', pattern: /\.eq\(['"]token['"]/ },
  // Room-QR guest grant cookie.
  { name: 'qr-grant', pattern: /requireGrant|grantCookie|room_qr/ },
];

function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...routeFiles(p));
    else if (entry.name === 'route.ts') out.push(p);
  }
  return out;
}

interface ServiceRoleRoute {
  path: string;
  mechanisms: string[];
}

function serviceRoleRoutes(): ServiceRoleRoute[] {
  return routeFiles(API_DIR)
    .map((p) => ({ p, src: readFileSync(p, 'utf8') }))
    .filter(({ src }) => SERVICE_ROLE.test(src))
    .map(({ p, src }) => ({
      path: relative(API_DIR, p),
      mechanisms: MECHANISMS.filter((m) => m.pattern.test(src)).map((m) => m.name),
    }));
}

describe('service-role route authorization', () => {
  it('every RLS-bypassing route establishes a caller identity', () => {
    const unauthorized = serviceRoleRoutes()
      .filter((r) => r.mechanisms.length === 0)
      .map((r) => r.path);

    expect(
      unauthorized,
      `These routes bypass RLS but declare no recognized caller-identity check:\n` +
        unauthorized.map((p) => `  - ${p}`).join('\n') +
        `\n\nEither add the check, or — if the route uses a mechanism this guard ` +
        `does not know yet — add it to MECHANISMS in this file so the widening is ` +
        `reviewable.`,
    ).toEqual([]);
  });

  it('finds a non-trivial number of service-role routes (sanity: path resolved)', () => {
    // 51 when written. A floor, not the count: this must fail when the glob or
    // the import pattern stops matching, which would make the assertion above
    // pass over an empty set forever — the failure mode the pgTAP suite's
    // assertion (0) exists to prevent.
    expect(serviceRoleRoutes().length).toBeGreaterThanOrEqual(45);
  });
});
