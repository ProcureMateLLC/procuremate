import { matchesEmailAllowlist } from '@/lib/auth/email-allowlist';

/**
 * Whether self-serve camera setup is open to customers (PM-284).
 *
 * Setup runs through ProcureMate Desktop, which bundles the Camera Helper.
 * NEXT_PUBLIC_CAMERA_CONNECT_READY is a rollout gate: keep it false until
 * installed acceptance (PM-498) passes and the team opens self-serve setup.
 *
 * While a session is gated — this switch false AND the session not on the
 * preview allowlist — the status hub remains visible, but helper install/pairing
 * actions stay hidden. Every "Add camera" entry point still links to
 * /camera/connect, which then shows the gated page: setup is switched on
 * workspace by workspace, and emailing support gets it switched on and the
 * camera connected. The allowlist below is per person, so support switches a
 * workspace on by listing every owner's and manager's email — otherwise a second
 * manager still sees the gated page.
 *
 * Env-overridable so the approved rollout can open from Vercel config instead
 * of a code change. NEXT_PUBLIC_ so client components gating on it get the same
 * answer as the server.
 *
 * This switch is all-or-nothing. To exercise the flow in prod WITHOUT shipping
 * it to customers, leave it false and list the tester's email in
 * CAMERA_PREVIEW_EMAILS instead — see isCameraPreviewer below.
 */
export const CAMERA_CONNECT_READY = process.env.NEXT_PUBLIC_CAMERA_CONNECT_READY === 'true';

/**
 * The one way forward from a gated session: email support, who switch camera setup
 * on and connect the camera with the customer. Shared by the gated /camera/connect
 * page and ConnectCameraCallout so the address and subject cannot drift apart.
 */
export const CAMERA_SETUP_SUPPORT_MAILTO =
  'mailto:support@procuremateai.com?subject=Switch%20on%20camera%20setup';

/**
 * The gated session's title, per person: support switches setup on workspace by
 * workspace, but the check is the person's (`isCameraPreviewer`). Shared by the
 * gated /camera/connect page and the Desktop card so the two say the same thing.
 */
export const CAMERA_SETUP_NOT_ON_TITLE = 'Camera setup isn’t switched on for you yet';

/**
 * Whether `email` gets the Camera Helper surfaces — the global switch above, widened
 * by a per-tester preview allowlist (`CAMERA_PREVIEW_EMAILS`, comma-separated,
 * resolved server-side in the (app) layout).
 *
 * This exists because the global flag is all-or-nothing: turning it on to test
 * the flow in prod turns it on for every customer too. An unset allowlist means
 * nobody, so this only ever opens the door wider for named testers, never
 * narrower for anyone else.
 *
 * Pure: both the allowlist and the master switch are parameters rather than
 * reads of `process.env`, so every branch is reachable from a unit test and the
 * allowlist itself never reaches the browser — only a resolved verdict does
 * (`resolveCameraSetup`). `ready` defaults to the module constant so the
 * server call sites read naturally; tests pass it explicitly.
 *
 * Address matching (exact, trimmed, case-folded, no domain suffixes) lives in
 * `matchesEmailAllowlist` — shared with the restock preview so the two gates
 * cannot drift into two different ideas of what "on the list" means.
 */
export function isCameraPreviewer(
  email: string | null | undefined,
  allowlist: string | null | undefined,
  ready: boolean = CAMERA_CONNECT_READY,
): boolean {
  // The switch wins outright: once the rollout gate opens, everyone is a
  // previewer and identity is irrelevant.
  if (ready) return true;
  return matchesEmailAllowlist(email, allowlist);
}

export type DottedVersionComparison = -1 | 0 | 1;

function parseDottedVersion(version: string): number[] | null {
  if (!/^\d+(?:\.\d+)+$/.test(version)) return null;
  const parts = version.split('.').map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

/**
 * Compare numeric dotted versions without pulling a semver implementation into
 * the camera bootstrap path. Camera Helper release versions are intentionally
 * narrower than semver: digits separated by dots, with no prerelease/build
 * suffixes. Malformed input returns null so every caller can fail closed.
 */
export function compareDottedVersions(
  installed: string,
  minimum: string,
): DottedVersionComparison | null {
  const installedParts = parseDottedVersion(installed);
  const minimumParts = parseDottedVersion(minimum);
  if (!installedParts || !minimumParts) return null;

  const partCount = Math.max(installedParts.length, minimumParts.length);
  for (let index = 0; index < partCount; index += 1) {
    const installedPart = installedParts[index] ?? 0;
    const minimumPart = minimumParts[index] ?? 0;
    if (installedPart < minimumPart) return -1;
    if (installedPart > minimumPart) return 1;
  }
  return 0;
}

export function isValidDottedVersion(version: string): boolean {
  return parseDottedVersion(version) !== null;
}

export function isAgentVersionSupported(
  installed: string | null | undefined,
  minimum: string | null | undefined,
): boolean {
  if (!installed || !minimum) return false;
  const comparison = compareDottedVersions(installed, minimum);
  return comparison !== null && comparison >= 0;
}
