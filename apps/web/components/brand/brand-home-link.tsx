'use client';

import Link from 'next/link';
import { useSyncExternalStore } from 'react';
import { isElectron } from '@/lib/platform';

const emptySubscribe = () => () => {
  /* the snapshot never changes; nothing to unsubscribe */
};

/**
 * "Click the logo to go home." On web, that means the marketing site root.
 * In the Electron desktop app it means the product entry — `/dashboard`,
 * which the middleware will route to login if the user isn't signed in.
 *
 * SSR renders the web href (`/`). After hydration we re-render with the
 * platform-correct href. There's a brief window where clicking the logo
 * before hydration lands on `/`, but the Electron main-process navigation
 * guard catches that case and opens it in the user's browser — so the
 * worst-case outcome is a small flash, never a leaked marketing page in
 * the desktop window.
 */
export function BrandHomeLink({
  children,
  className,
  'aria-label': ariaLabel,
}: {
  children: React.ReactNode;
  className?: string;
  'aria-label'?: string;
}) {
  // The platform is a fact about the environment, not state: server snapshot
  // says web, the post-hydration client snapshot answers for real.
  const desktop = useSyncExternalStore(emptySubscribe, isElectron, () => false);
  const href = desktop ? '/dashboard' : '/';

  return (
    <Link href={href} className={className} aria-label={ariaLabel}>
      {children}
    </Link>
  );
}
