import { expect } from 'vitest';

/**
 * The cross-org denial contract, in one place.
 *
 * A tenant-isolation test only proves anything if the route is handed a row
 * that EXISTS and belongs to someone else. The common alternative — mocking an
 * empty result and asserting a 404 — passes just as happily when the handler's
 * `.eq('organization_id', …)` is deleted, because an unscoped query against an
 * empty mock also returns nothing. The audit of the last 30 fix commits found
 * exactly that: arg-blind mocks where dropping the org filter left CI green.
 * `app/api/agent/__tests__/thumbnails.test.ts` has the shape that works —
 * `cameraLookupChain({ data: { organization_id: 'someone-else' } })` — and
 * `FOREIGN_ORG_ID` below exists so every test spells that idea the same way.
 *
 * **Denial is 404, never 403.** A 403 confirms the row is real: a user in org A
 * who probes `/api/invoices/<uuid>` learns that invoice exists, just not for
 * them, which turns any id-accepting route into an enumeration oracle. 404
 * collapses "no such row" and "not yours" into one answer, so a prober learns
 * nothing either way. The cost is that a genuine typo and a permission problem
 * look identical in support — accepted deliberately; correlate via the
 * `x-request-id` on the response and the matching server log.
 */

/** The other tenant. One spelling, so cross-org tests read alike everywhere. */
export const FOREIGN_ORG_ID = '00000000-0000-4000-8000-0000000000ff';

interface DeniedOptions {
  /**
   * Values that must not appear anywhere in the response body — the foreign
   * org's id, a display name, a vendor. Without this a route could 404 and
   * still echo the row it refused to serve.
   */
  mustNotLeak?: string[];
}

/**
 * Assert a response denied a cross-org access in the agreed shape.
 *
 * Reads the body as text (not JSON) so the leak check also covers a handler
 * that returned a non-envelope error, and so a malformed body fails loudly
 * rather than throwing inside the assertion.
 */
export async function expectCrossOrgDenied(res: Response, opts: DeniedOptions = {}): Promise<void> {
  // `clone()`, not `res.text()`: a Response body streams once, so reading it
  // here would make the caller's own `res.json()` throw on an already-consumed
  // body. Callers routinely assert a route-specific `error.code` alongside this.
  const body = await res.clone().text();

  // 403 is called out by name: it is the plausible-looking wrong answer, and a
  // bare "expected 404" would leave the next person guessing why.
  expect(
    res.status,
    res.status === 403
      ? `Cross-org access answered 403, which confirms the row exists and makes this ` +
          `route an enumeration oracle. Deny with 404. Body: ${body}`
      : `Cross-org access must be denied with 404. Body: ${body}`,
  ).toBe(404);

  for (const secret of opts.mustNotLeak ?? []) {
    expect(body, `denial body leaked a foreign-org value (${secret})`).not.toContain(secret);
  }
}
