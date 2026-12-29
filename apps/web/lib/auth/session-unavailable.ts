import { safeRedirectPath } from '@/lib/url/safe-redirect';

export const SESSION_UNAVAILABLE_MESSAGE =
  'We could not check your sign-in right now. Please try again in a moment.';
export const AUTH_UNAVAILABLE_PATH = '/auth/unavailable';

/** A failed lookup is not evidence that the account or session is missing. */
export class SessionUnavailableError extends Error {
  constructor(cause: unknown) {
    super(SESSION_UNAVAILABLE_MESSAGE, { cause });
    this.name = 'SessionUnavailableError';
  }
}

export function sessionRetryPath(next: string | null | undefined, origin?: string): string {
  const target = safeRedirectPath(next, origin);
  return new URL(target, 'http://localhost').pathname === AUTH_UNAVAILABLE_PATH
    ? '/dashboard'
    : target;
}

export function sessionUnavailablePath(next: string, origin?: string): string {
  return `${AUTH_UNAVAILABLE_PATH}?next=${encodeURIComponent(sessionRetryPath(next, origin))}`;
}
