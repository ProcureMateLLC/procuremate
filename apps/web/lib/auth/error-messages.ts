/**
 * Maps raw Supabase auth error messages into user-friendly copy.
 *
 * Supabase strings ("Invalid login credentials", "User already registered", etc)
 * leak implementation details and read like server errors. Anything not in this
 * table falls back to a generic message — never echo the raw error to the user.
 */

const MAP: { test: RegExp; message: string }[] = [
  { test: /invalid login credentials/i, message: 'Wrong email or password.' },
  {
    test: /email not confirmed/i,
    message: 'Please confirm your email — check your inbox for the link.',
  },
  {
    test: /user already registered/i,
    message: 'An account with that email already exists. Try signing in instead.',
  },
  { test: /password should be at least/i, message: 'Password must be at least 8 characters.' },
  {
    test: /weak password|password is too weak/i,
    message: 'Password is too weak — try a longer mix of letters, numbers, and symbols.',
  },
  { test: /unable to validate email address/i, message: 'That email address looks malformed.' },
  { test: /signup is disabled/i, message: 'Signups are temporarily disabled. Try again later.' },
  {
    test: /email.*send|send.*email|smtp|email.*not.*enabled|email.*disabled/i,
    message: 'Email delivery is not configured on this account. Sign in with Google instead.',
  },
  {
    test: /email.*domain|domain.*not.*authorized/i,
    message: 'That email domain is not permitted for signup.',
  },
  {
    test: /rate limit|too many requests/i,
    message: 'Too many attempts — wait a minute and try again.',
  },
  { test: /token has expired|invalid.*token/i, message: 'That link expired. Request a new one.' },
  { test: /missing auth code/i, message: 'Authentication failed. Please sign in again.' },
  {
    test: /session not established/i,
    message: 'Your session could not be created. Please try again.',
  },
  {
    test: /network|failed to fetch/i,
    message: "Couldn't reach the server. Check your connection and try again.",
  },
];

export function friendlyAuthError(
  raw: string | null | undefined,
  fallback = 'Something went wrong. Please try again.',
): string {
  if (!raw) return fallback;
  for (const { test, message } of MAP) {
    if (test.test(raw)) return message;
  }
  return fallback;
}

/**
 * Login-page copy for a refused sign-in step. A 429 is the person's own doing;
 * a 503 means the rate limiter could not decide (Redis outage or a full
 * per-instance fallback) — telling THAT person "too many attempts" sends them
 * to reset a password that was never the problem.
 */
export function signInLimitMessage(status: number): string {
  return status === 503
    ? 'Sign-in is temporarily unavailable. Please try again in a few minutes.'
    : 'Too many attempts. Try again in a few minutes.';
}
