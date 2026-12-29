/** device_info key the discovery route stamps (server time) on every report. */
export const LAST_REPORTED_AT_KEY = 'last_reported_at';

/** Server-stamped by the atomic resume RPC; discovery preserves this metadata. */
export const MONITORING_RESUMED_AT_KEY = 'monitoring_resumed_at';

/** Missing is legacy; a present malformed value must not claim fresh video. */
export function monitoringResumedAt(deviceInfo: unknown): string | undefined {
  if (!deviceInfo || typeof deviceInfo !== 'object' || Array.isArray(deviceInfo)) return undefined;
  if (!Object.hasOwn(deviceInfo, MONITORING_RESUMED_AT_KEY)) return undefined;
  const value = (deviceInfo as Record<string, unknown>)[MONITORING_RESUMED_AT_KEY];
  return typeof value === 'string' ? value : '';
}

/** One non-empty trimmed string from a camera's device_info JSON; anything else is null. */
export function deviceInfoText(deviceInfo: unknown, key: string): string | null {
  if (!deviceInfo || typeof deviceInfo !== 'object' || Array.isArray(deviceInfo)) return null;
  const value = (deviceInfo as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** Hidden from setup lists by an admin (Dismiss on the Cameras page, or Remove). */
export function isSetupDismissed(deviceInfo: unknown): boolean {
  return deviceInfoText(deviceInfo, 'setup_dismissed_at') !== null;
}
