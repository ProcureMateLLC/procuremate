/**
 * Whether a daily-summary digest has anything worth emailing. The notifications
 * cron previously sent the digest every day whenever a user opted in — even when
 * the org had zero activity — producing contextless "Events today: 0 · … · 0,
 * no inflows, no outflows" emails (PM-226). Gate the send on this: skip when
 * every signal is zero.
 */
export interface DigestSignals {
  eventsToday: number;
  pendingReview: number;
  lowStockCount: number;
  offlineCameras: number;
  inflowCount: number;
  outflowCount: number;
  /**
   * People waiting on the hub to answer a stock request (PM-340).
   *
   * This is the one signal that is a person rather than a number: someone at a
   * satellite is stuck until the hub answers. It counts as content on its own.
   *
   * Required, not optional. It was optional while the requests table was still
   * landing (PM-341), and the consequence was that the cron never passed it — so
   * for the month it stayed optional, a day whose only news was "three people
   * are blocked" counted as an empty day and no digest went out. Making it
   * required is what stops that recurring.
   */
  requestsWaiting: number;
}

export function dailyDigestHasContent(d: DigestSignals): boolean {
  return (
    d.eventsToday > 0 ||
    d.pendingReview > 0 ||
    d.lowStockCount > 0 ||
    d.offlineCameras > 0 ||
    d.inflowCount > 0 ||
    d.outflowCount > 0 ||
    d.requestsWaiting > 0
  );
}
