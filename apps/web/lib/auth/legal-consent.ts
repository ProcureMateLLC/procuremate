import { safeRedirectPath } from '@/lib/url/safe-redirect';

/** Keep the original destination, but never make consent redirect to itself. */
export function legalConsentNext(value: string | null | undefined): string {
  const next = safeRedirectPath(value);
  return new URL(next, 'http://localhost').pathname.startsWith('/auth/consent')
    ? '/dashboard'
    : next;
}

export function legalConsentPath(next: string): string {
  return `/auth/consent?next=${encodeURIComponent(legalConsentNext(next))}`;
}
