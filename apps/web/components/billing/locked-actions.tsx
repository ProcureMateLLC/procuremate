'use client';

import { useState } from 'react';
import { signOutCurrentDevice } from '@/components/auth/sign-out-button';

/**
 * Escape hatch on the /billing/locked page: a locked-out user must always be
 * able to sign out (e.g. to switch to an unlocked account) even when the
 * checkout form can't load.
 */
export function SignOutLink() {
  const [signingOut, setSigningOut] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <button
        type="button"
        disabled={signingOut}
        onClick={() => {
          setSigningOut(true);
          setFailed(false);
          void signOutCurrentDevice().catch(() => {
            setSigningOut(false);
            setFailed(true);
          });
        }}
        style={{
          background: 'transparent',
          border: 'none',
          padding: 0,
          color: 'inherit',
          textDecoration: 'underline',
          cursor: 'pointer',
          font: 'inherit',
        }}
      >
        {signingOut ? 'Signing out…' : 'Sign out'}
      </button>
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          Could not sign out. Check your connection and try again.
        </p>
      )}
    </>
  );
}
