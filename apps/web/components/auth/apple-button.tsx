'use client';

import { Button } from '@/components/ui/button';
import { useDesktopAuth } from './use-desktop-auth';

export function AppleButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  const desktop = useDesktopAuth();
  if (!desktop || !window.procuremateDesktopAppleSignIn) return null;

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="lg"
        onClick={onClick}
        disabled={disabled}
        className="w-full gap-3"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" className="h-5 w-5" fill="currentColor">
          <path d="M17.05 12.54c.02 3.04 2.67 4.05 2.7 4.07-.02.07-.42 1.44-1.4 2.86-.85 1.23-1.73 2.45-3.12 2.48-1.36.03-1.8-.8-3.36-.8-1.56 0-2.05.78-3.34.83-1.34.05-2.35-1.33-3.21-2.56-1.75-2.52-3.08-7.12-1.28-10.23a4.98 4.98 0 0 1 4.21-2.56c1.32-.03 2.57.89 3.37.89.8 0 2.3-1.1 3.88-.94.66.03 2.52.27 3.72 2.02-.1.06-2.22 1.3-2.17 3.94ZM14.48 4.9c.71-.86 1.19-2.06 1.06-3.25-1.03.04-2.27.69-3.01 1.55-.66.76-1.24 1.98-1.08 3.15 1.15.09 2.32-.59 3.03-1.45Z" />
        </svg>
        Continue with Apple
      </Button>
      <p className="text-center text-body-sm text-navy-60">
        Sign-in opens in your browser, then returns you to ProcureMate.
      </p>
    </>
  );
}
