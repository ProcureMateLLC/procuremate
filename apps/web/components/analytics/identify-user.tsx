'use client';

import { useEffect } from 'react';
import { identify } from '@/lib/analytics/track';

/**
 * Identifies the signed-in user in PostHog on every authed page mount. Covers
 * ALL entry paths — returning-session navigation and OAuth, not just the
 * email/password login button (which does a full-page reload and never had the
 * user id to hand). `identify()` is a safe no-op when PostHog isn't loaded.
 */
export function IdentifyUser({ userId }: { userId: string }) {
  useEffect(() => {
    identify(userId);
  }, [userId]);
  return null;
}
