import { matchesEmailAllowlist } from '@/lib/auth/email-allowlist';

/**
 * Whether the Restock board (`/buy`, plus its `/restock` and `/orders` aliases)
 * is ready for customers.
 *
 * Marketplace is included in every subscription plan. The customer release
 * is open by default; an explicit false temporarily withholds it. NEXT_PUBLIC_
 * keeps client navigation and server access checks on the same build-time setting.
 *
 * This switch is all-or-nothing. To use the board in prod WITHOUT opening it to
 * customers, set it false and list the tester's email in
 * RESTOCK_PREVIEW_EMAILS instead — see isRestockPreviewer below.
 */
export const RESTOCK_READY = process.env.NEXT_PUBLIC_RESTOCK_READY !== 'false';

/**
 * The `code` a gated restock endpoint answers 403 with.
 *
 * Lives in this module — pure, no `server-only` — precisely so both sides of the
 * wire can import the same string: the web route guard that emits it, and the
 * mobile Buy screen that reads it to render "coming soon" rather than
 * "couldn't load". That distinction is the whole point; a feature that isn't
 * switched on yet must not look like one that is broken.
 */
export const RESTOCK_UNAVAILABLE_CODE = 'restock_unavailable';

/**
 * Whether `email` gets the live Restock board — the global switch above,
 * widened by a per-tester preview allowlist (`RESTOCK_PREVIEW_EMAILS`,
 * comma-separated, resolved server-side in the (app) layout).
 *
 * This exists because the global flag is all-or-nothing: turning it on to use
 * the board in prod turns it on for every customer too. An unset allowlist
 * means nobody, so this only ever opens the door wider for named testers, never
 * narrower for anyone else.
 *
 * Pure: both the allowlist and the master switch are parameters rather than
 * reads of `process.env`, so every branch is reachable from a unit test and the
 * allowlist itself never reaches the browser — only the resolved boolean does.
 * `ready` defaults to the module constant so the server call sites read
 * naturally; tests pass it explicitly. Address matching (exact, case-folded,
 * no domain suffixes) is `matchesEmailAllowlist`'s job — the same rule the
 * camera preview uses.
 */
export function isRestockPreviewer(
  email: string | null | undefined,
  allowlist: string | null | undefined,
  ready: boolean = RESTOCK_READY,
): boolean {
  // The switch wins outright: once Restock ships, everyone gets the board and
  // identity is irrelevant.
  if (ready) return true;
  return matchesEmailAllowlist(email, allowlist);
}
