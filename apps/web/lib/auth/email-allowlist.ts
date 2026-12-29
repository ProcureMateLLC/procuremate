/**
 * Exact-match membership test for a comma-separated email allowlist.
 *
 * One matching rule shared by every "named testers only" rollout gate — the
 * camera preview (`CAMERA_PREVIEW_EMAILS`, PM-284) and the restock preview
 * (`RESTOCK_PREVIEW_EMAILS`) — so widening or tightening how an address is
 * compared is one edit rather than two that can drift apart.
 *
 * Pure: the list is a parameter rather than a read of `process.env`, so every
 * branch is reachable from a unit test and callers stay free to resolve the
 * list server-side and publish only the resulting boolean to the browser.
 *
 * Matching is `===` on the whole trimmed, case-folded address. No domain
 * suffixes and no `+tag` normalization, both deliberate: anyone can register
 * `notriley@…` or a mailbox at a shared domain, so a substring or suffix rule
 * would hand the preview to strangers. The cost is that a tester listed as
 * `riley@x.com` who signs in as `riley+qa@x.com` is refused — list the address
 * they actually sign in with.
 *
 * An unset or blank list means NOBODY, so a gate built on this only ever opens
 * the door for named testers and never widens by accident.
 */
export function matchesEmailAllowlist(
  email: string | null | undefined,
  allowlist: string | null | undefined,
): boolean {
  if (!email || !allowlist) return false;
  const wanted = email.trim().toLowerCase();
  if (!wanted) return false;
  return allowlist.split(',').some((entry) => entry.trim().toLowerCase() === wanted);
}
