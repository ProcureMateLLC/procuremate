'use client';

import { useEffect } from 'react';
import { Button } from '@/components/ui/button';

export function DesktopReturn({ target }: { target: string }) {
  useEffect(() => {
    window.location.href = target;
  }, [target]);
  return (
    <>
      <p className="text-body text-navy-60">
        Your sign-in will finish in the app. If asked, allow your browser to open ProcureMate.
      </p>
      <Button asChild size="lg" className="w-full">
        <a href={target}>Open ProcureMate</a>
      </Button>
      <p className="text-body-sm text-navy-60">You can close this tab after the app opens.</p>
    </>
  );
}
