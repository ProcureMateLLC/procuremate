'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import * as Sentry from '@sentry/nextjs';
import { Button } from '@/components/ui/button';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // A React error boundary HANDLES the error, so it never reaches Sentry's
  // global window handler. Report it here (mirrors app/global-error.tsx) —
  // otherwise every render crash caught by this boundary is invisible.
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <div className="container flex min-h-screen items-center justify-center py-12">
      <div className="max-w-md space-y-4 text-center">
        <h1 className="text-h2 font-bold text-navy">Something went wrong</h1>
        <p className="text-body-sm text-navy-60">
          {error.message || 'An unexpected error occurred.'}
        </p>
        {error.digest && (
          <p className="font-mono text-tiny text-navy-60">Reference: {error.digest}</p>
        )}
        <div className="flex justify-center gap-2 pt-2">
          <Button onClick={reset}>Try again</Button>
          <Button variant="outline" asChild>
            <Link href="/dashboard">Go to dashboard</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
