/**
 * The Help & privacy screen's words, kept as data so a test can pin them.
 *
 * `PRIVACY_POSTURE_BULLETS` is copied VERBATIM from the web's `/readme` page
 * (`apps/web/app/(app)/readme/page.tsx`, the eight bullets under "Privacy
 * posture") as that page renders them — `&apos;` as a straight apostrophe,
 * the one typographic ’ where the page has it, JSX whitespace collapsed. That
 * factual processing disclosure must stay aligned: change it there first,
 * then here, never here alone. Synchronization does not imply legal approval.
 */
import { PRIVACY_URL } from '../settings/settings-screen';

export const HOW_IT_WORKS_STEPS = [
  {
    title: 'Scan a shelf',
    detail: 'Point the phone at a shelf, or type what you see. ProcureMate reads the count.',
  },
  {
    title: 'Review what changed',
    detail: 'Every change a camera or a scan proposes waits for a person to confirm it first.',
  },
  {
    title: 'Buy or move',
    detail:
      'When a room runs short, ProcureMate says whether to move stock from another room or buy more.',
  },
] as const;

export const PRIVACY_POSTURE_BULLETS = [
  "The network-camera monitor processes video on the facility computer. When it detects a shelf action, it may send short image clips of the selected area and nearby context through ProcureMate's cloud to Google Gemini to identify the product. Clips may include hands or people. Continuous video never leaves that machine.",
  'Clips and results travel over authenticated HTTPS to ProcureMate. Local review pictures stop being available after seven days, or sooner at the 400-event limit. Google may retain API prompts, context and responses for up to 55 days for abuse monitoring.',
  "Shelf photos you upload yourself (photo, batch, or mobile scans) are identified by Anthropic's Claude.",
  'No facial recognition.',
  'Camera results remain proposed inventory changes behind the review gate. Network-camera auto-apply is off by default.',
  "Security-camera credentials stay on-site in ProcureMate Desktop's operating system keychain.",
  'Postgres row-level security enforces strict tenant isolation on every query.',
  'Pause monitoring with one click. Revoke a teammate’s access immediately.',
] as const;

/** The same page the Settings legal row opens. */
export const PRIVACY_POLICY_URL = PRIVACY_URL;
export const SUPPORT_EMAIL_ADDRESS = 'support@procuremateai.com';
export const SUPPORT_EMAIL_URL = `mailto:${SUPPORT_EMAIL_ADDRESS}`;
export const BUG_REPORT_EMAIL_URL = `mailto:${SUPPORT_EMAIL_ADDRESS}?subject=Bug%20report`;

/** The slice of the Expo config the version line reads; `null` when Constants has none. */
export type AppVersionSource = Readonly<{
  version?: string;
  ios?: Readonly<{ buildNumber?: string }>;
  android?: Readonly<{ versionCode?: number }>;
}> | null;

/**
 * "App version 1.4.0 (build 27)". A missing value reads as "unknown" rather
 * than crashing a support screen — the one screen that must always open.
 */
export function appVersionLabel(config: AppVersionSource | undefined): string {
  const version = config?.version?.trim() ? config.version.trim() : 'unknown';
  const iosBuild = config?.ios?.buildNumber?.trim();
  const androidBuild = config?.android?.versionCode;
  const build =
    iosBuild && iosBuild.length > 0
      ? iosBuild
      : typeof androidBuild === 'number' && Number.isFinite(androidBuild)
        ? String(androidBuild)
        : 'unknown';
  return `App version ${version} (build ${build})`;
}
