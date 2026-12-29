/**
 * Auth `user_metadata` key that records when this user finished (or skipped)
 * the welcome tour. Lives on the auth user, not the browser: localStorage
 * alone re-showed the tour on every device, every origin, and every time the
 * local cache key was bumped — a "once per user" promise needs a per-user
 * store. No schema change: user_metadata is a free-form JSON bag on auth.users.
 *
 * Client-safe (no server imports) — the provider writes it, `read.ts` reads it.
 */
export const TOUR_COMPLETED_KEY = 'tour_completed_at';

/** Pure: read the completion stamp out of an auth `user_metadata` bag. */
export function tourCompletedFrom(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const value = (metadata as Record<string, unknown>)[TOUR_COMPLETED_KEY];
  return typeof value === 'string' && value.length > 0 ? value : null;
}
