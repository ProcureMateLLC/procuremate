import { redirect } from 'next/navigation';

/**
 * The old org-creation form lived here. It is superseded by the conversational
 * onboarding agent (§5.1: no forms). Anything that still points at /setup
 * (e.g. legacy links, requireSession's no-org redirect) funnels to /onboarding.
 */
export default function SetupPage() {
  redirect('/onboarding');
}
