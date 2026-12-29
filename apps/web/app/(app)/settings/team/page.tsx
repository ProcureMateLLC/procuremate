import { redirect } from 'next/navigation';

// Team management now lives in a single canonical surface: Settings → Members.
// This route used to be a second, parallel team page (the "Manage" link looped
// between the two). Keep the URL working by redirecting to the Members tab.
export default function TeamPage() {
  redirect('/settings?tab=members');
}
