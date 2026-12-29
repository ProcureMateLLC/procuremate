'use client';

import { createClient } from '@/lib/supabase/client';
import { resetAnalytics } from '@/lib/analytics/track';

/**
 * Single source of truth for sign-out.
 *
 * - `scope: 'local'` ends this session while keeping the user's other devices signed in.
 * - `window.location.href` forces a full-page navigation so the App Router
 *   cache is purged and the next request sees the cleared cookies.
 * - Lands on the marketing site (`/`) for now; logged-out visitors see the
 *   landing page there (logged-in ones are redirected to /dashboard).
 */
export async function signOutCurrentDevice(): Promise<void> {
  const supabase = createClient();
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) throw error;
  // Clear the PostHog identity before we leave so the next user on a shared
  // device starts a fresh anonymous session.
  resetAnalytics();
  window.location.href = '/';
}
