import { getVerticalConfig, type Vertical } from '@procuremate/shared-types';

/**
 * The printable monitoring notice the Terms promise camera setup gives each
 * workspace, worded for its type of business. The per-vertical copy already lives in
 * `verticals.ts` as `signageTemplate`; this pure builder shapes it into the
 * fields the poster (web print view + PDF) renders, so both surfaces stay
 * identical and there is one source of truth for the notice content.
 *
 * Kept pure (no Date.now) — the caller passes a preformatted `date` so output is
 * deterministic and unit-testable.
 */
export interface MonitoringNotice {
  /** Large poster heading. */
  heading: string;
  /** The vertical's monitoring statement (the body of the notice). */
  statement: string;
  /** Facility attribution, or null when no facility name is available. */
  facilityLine: string | null;
  /** Effective-date line, or null when no date is supplied. */
  footer: string | null;
}

/** Stable filename for the downloadable PDF. */
export const NOTICE_FILENAME = 'monitoring-notice.pdf';

/**
 * Which notice a workspace promised to post (PM-641). The acknowledgment
 * records it, and a workspace that acknowledged another version is asked to
 * post the new one the next time it opens camera setup or Camera settings.
 * Bump it whenever any vertical's `signageTemplate` changes what the notice
 * says; `__tests__/notice-version.test.ts` pins the templates' digest to this
 * value, so a template edit without a bump fails. '2026-10-22' is the corrected
 * copy (#1023); '2026-10-23' drops medication storage from the nursing notice.
 */
export const MONITORING_NOTICE_VERSION = '2026-10-23';

export function buildMonitoringNotice(input: {
  vertical: Vertical;
  facilityName?: string | null;
  date?: string;
}): MonitoringNotice {
  const facility = input.facilityName?.trim() ?? '';
  return {
    heading: 'NOTICE — AREA MONITORED',
    statement: getVerticalConfig(input.vertical).signageTemplate,
    facilityLine: facility.length > 0 ? facility : null,
    footer: input.date ? `Effective ${input.date}` : null,
  };
}
