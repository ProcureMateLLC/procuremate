/**
 * Thin wrapper around posthog-js capture(). Safe to call from anywhere —
 * silently no-ops when PostHog isn't loaded (no key configured, SSR, etc).
 *
 * Centralized event names so the funnel stays consistent.
 */

export type EventName =
  | 'signup_completed'
  | 'inventory_item_added'
  | 'inventory_csv_imported'
  | 'team_member_invited'
  | 'tour_started'
  | 'tour_step'
  | 'tour_completed'
  | 'tour_skipped'
  | 'spend_filters_applied'
  | 'spend_details_opened'
  | 'spend_evidence_opened'
  | 'spend_facts_page_loaded'
  | 'spend_export_requested'
  | 'discovery_item_opened'
  | 'discovery_item_hidden'
  | 'discovery_evidence_opened'
  | 'discovery_more_loaded';

export function track(event: EventName, properties?: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  // posthog-js attaches itself to window.posthog after init.
  const ph = (window as unknown as { posthog?: { capture: (e: string, p?: object) => void } })
    .posthog;
  if (!ph) return;
  try {
    ph.capture(event, properties);
  } catch {
    // ignore — analytics must never break the app
  }
}

/** Identify the current user in PostHog. Call once after login/signup. */
export function identify(userId: string, traits?: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  const ph = (
    window as unknown as {
      posthog?: { identify: (id: string, traits?: object) => void };
    }
  ).posthog;
  if (!ph) return;
  try {
    ph.identify(userId, traits);
  } catch {
    // ignore
  }
}

/**
 * Clear the identified user on sign-out so the next person on a shared device
 * doesn't inherit the previous distinct_id. Safe no-op when PostHog is absent.
 */
export function resetAnalytics(): void {
  if (typeof window === 'undefined') return;
  const ph = (window as unknown as { posthog?: { reset: () => void } }).posthog;
  if (!ph) return;
  try {
    ph.reset();
  } catch {
    // ignore
  }
}
