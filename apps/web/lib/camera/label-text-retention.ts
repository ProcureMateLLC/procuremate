/**
 * Days a reviewed camera reading keeps its full label transcript before the
 * daily prune cron clears it. It is `CAMERA_LABEL_TEXT_RETENTION_DAYS`'s
 * default, and the privacy page states this number, so setting a different
 * value in production also means changing that page.
 */
export const CAMERA_LABEL_TEXT_RETENTION_DEFAULT_DAYS = 90;
