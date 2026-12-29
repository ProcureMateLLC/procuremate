import 'server-only';
import { cache } from 'react';
import { getSession, requireSession, type SessionContext } from '@/lib/auth/session';
import { getEnv } from '@/lib/env';
import { fail } from '@/lib/api/respond';
import { isRestockPreviewer, RESTOCK_UNAVAILABLE_CODE } from './restock-availability';

/**
 * Whether THIS session gets the live Restock board rather than "coming soon".
 *
 * The one place that knows `RESTOCK_PREVIEW_EMAILS` exists. Every server
 * surface that gates on restock availability calls this instead of pairing the
 * env var with `isRestockPreviewer` itself, so widening the rule later (a domain
 * suffix, a per-org flag) is one edit rather than a hunt for call sites.
 *
 * `server-only` and cache() are both load-bearing: the first keeps the allowlist
 * out of the client bundle by making a client import a build error rather than a
 * silent `undefined`, and the second means the layout and the page asking during
 * one render resolve a single session lookup and one identical answer.
 */
export const restockAccessForSession = cache(async (): Promise<boolean> => {
  const session = await requireSession();
  // Marketplace is included in every plan; only the rollout switch applies here.
  return isRestockPreviewer(session.email, getEnv().RESTOCK_PREVIEW_EMAILS);
});

/**
 * Enforce an explicitly paused Restock rollout on an API route. Shopping is
 * open by default; during a pause only allowlisted testers proceed.
 *
 * Why this exists: gating the page only guards page navigation. Next.js route
 * handlers don't run layouts and `middleware.ts` deliberately skips auth on
 * `/api` (PM-243), so a gated user's own browser — or curl with their session
 * cookie, or the mobile app, which has no server of its own and talks straight
 * to these endpoints — can otherwise still read vendor pricing and place real
 * orders on the customer's retailer account. The page gate is the courtesy; this
 * is the actual boundary.
 *
 * Contract:
 *  - Returns `null` when there is no session. The route's own auth gate owns the
 *    401; this guard only answers "is Restock open to this person", and a
 *    sessionless caller has already failed a stricter check.
 *  - A caller that already holds the session passes it. The Argus turn does:
 *    its gate runs many model steps after the turn authenticated, and a fresh
 *    lookup there can miss an expiring token and read as "no session" — which
 *    this contract would admit.
 *  - When the rollout switch is explicitly false, an unset allowlist admits
 *    nobody. Order submission always has its own role, setup and approval guards.
 *
 * Usage — call right after the route's own auth/role checks:
 *   const gated = await requireRestockAccess();
 *   if (gated) return gated;
 */
export async function requireRestockAccess(resolved?: SessionContext): Promise<Response | null> {
  const session = resolved ?? (await getSession());
  if (!session) return null;
  if (!isRestockPreviewer(session.email, getEnv().RESTOCK_PREVIEW_EMAILS)) {
    return fail('Restock is coming soon.', 403, RESTOCK_UNAVAILABLE_CODE);
  }
  return null;
}
