/**
 * Where the monitoring notice appears (PM-641). The notice is about cameras, so
 * it belongs to the camera journey only:
 * - /camera/connect: the plain setup card; the `?pair=` leg, held before
 *   anything is claimed; and beside the `?finish=` completion while the page
 *   hands back to the Helper (`camera-connect-wizard.tsx` has the detail).
 * - Camera settings, when `cameraSettingsInJourney` says so.
 * Never on the automatic legs (`?agent_id=`, pause, area, restore, reconnect),
 * on the dashboard, or anywhere else unrelated. It is not a hard gate: an
 * already-paired Helper's setup goes `?agent_id=` → `?finish=`, so its person
 * may first meet it at the completion. The enforced check before a camera
 * watches is the clip consent (#1021).
 *
 * - `acknowledge`: the full step — preview, print, and the posting promise —
 *   for an owner or manager when nobody in the workspace has made it.
 * - `reacknowledge`: the same step, titled "The monitoring notice changed", for
 *   an owner or manager when the workspace promised to post an older notice
 *   (`MONITORING_NOTICE_VERSION`), so the corrected one replaces it.
 * - `reprint`: a one-line reminder with a print link (the notice is posted per
 *   monitored area, so every new camera location needs one). Staff always get
 *   this, whatever was acknowledged.
 * - `hidden`: nothing.
 */
export type MonitoringNoticeStep = 'hidden' | 'acknowledge' | 'reacknowledge' | 'reprint';

/** Does this step ask for the posting promise (so camera setup holds on it)? */
export function noticeAsksToAcknowledge(step: MonitoringNoticeStep | undefined): boolean {
  return step === 'acknowledge' || step === 'reacknowledge';
}

/**
 * Is Camera settings part of this person's camera journey? Yes once a camera is
 * past setup, once a Helper (Desktop's built-in one included) is linked, or
 * whenever the person can start camera setup from the page. The last two put the
 * notice beside the Desktop card's "Camera setup" button on this page, which
 * opens the Helper directly. Desktop's tray item and tray status dialog open the
 * Helper without visiting this page; those people meet it on the `?pair=` leg
 * or the `?finish=` completion instead, and here afterwards via the Helper's
 * "Open Cameras" link. Having the tray open this page first is a Desktop change.
 */
export function cameraSettingsInJourney(input: {
  /** `countConfiguredCameras(hub.cameras)`. */
  configuredCameras: number;
  /** `hub.helpers.length`: paired, non-revoked Helpers. */
  linkedHelpers: number;
  /** Owner or manager, plan allows cameras, and camera setup is switched on for them. */
  canStartSetup: boolean;
}): boolean {
  return input.configuredCameras > 0 || input.linkedHelpers > 0 || input.canStartSetup;
}

export function decideMonitoringNoticeStep(input: {
  /** The page is camera setup, or Camera settings with `cameraSettingsInJourney` true. */
  cameraJourney: boolean;
  /** `org_settings` holds `signage.acknowledged_at` for this workspace. */
  acknowledged: boolean;
  /** …and `signage.acknowledged_version` is the current notice (`readSignageAcknowledgment`). */
  current: boolean;
  /**
   * Only an owner or manager makes the posting promise the Terms ask for, on the
   * workspace's behalf. Staff can still print the notice.
   */
  canAcknowledge: boolean;
}): MonitoringNoticeStep {
  if (!input.cameraJourney) return 'hidden';
  if (!input.canAcknowledge || input.current) return 'reprint';
  return input.acknowledged ? 'reacknowledge' : 'acknowledge';
}
