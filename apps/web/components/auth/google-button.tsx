'use client';

import { Button } from '@/components/ui/button';
import Link from 'next/link';
import { AuthDivider } from './auth-divider';
import { useDesktopAuth } from './use-desktop-auth';

/** Google "G" mark in its official four-color form. */
function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="h-5 w-5">
      <path
        fill="#4285F4"
        d="M23.52 12.27c0-.82-.07-1.6-.21-2.36H12v4.46h6.46a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.58-5.17 3.58-8.72Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.96-1.07 7.94-2.91l-3.88-3a7.2 7.2 0 0 1-4.06 1.15 7.14 7.14 0 0 1-6.7-4.93H1.29v3.1A12 12 0 0 0 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.3 14.31a7.18 7.18 0 0 1 0-4.62v-3.1H1.29a12 12 0 0 0 0 10.82l4.01-3.1Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.43-3.43A11.96 11.96 0 0 0 12 0 12 12 0 0 0 1.29 6.59l4.01 3.1A7.14 7.14 0 0 1 12 4.75Z"
      />
    </svg>
  );
}

interface GoogleButtonProps {
  onClick: () => void;
  /** Verb shown after "with Google" context — defaults to "Continue". */
  label?: string;
  disabled?: boolean;
}

/**
 * Branded "Continue with Google" button. Uses the secondary (white + navy
 * border) variant so it reads as a calm alternative to the aqua primary CTA,
 * with the official multi-color Google mark for instant recognition.
 */
export function GoogleButton({
  onClick,
  label = 'Continue with Google',
  disabled,
}: GoogleButtonProps) {
  const desktop = useDesktopAuth();
  if (desktop && !window.procuremateDesktopGoogleSignIn) {
    return (
      <p className="text-body-sm text-navy-60">
        Previously signed in with Google?{' '}
        <Link
          href="/forgot-password"
          className="font-medium text-navy underline underline-offset-4"
        >
          Set or reset your password
        </Link>{' '}
        to use the same account here.
      </p>
    );
  }
  return (
    <>
      <AuthDivider />
      <Button
        type="button"
        variant="secondary"
        size="lg"
        onClick={onClick}
        disabled={disabled}
        className="w-full gap-3"
      >
        <GoogleMark />
        {label}
      </Button>
      {desktop && !window.procuremateDesktopAppleSignIn && (
        <p className="text-center text-body-sm text-navy-60">
          Google opens in your browser, then returns you to ProcureMate.
        </p>
      )}
    </>
  );
}
