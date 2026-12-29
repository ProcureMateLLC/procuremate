'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { AppSidebar, type AppSidebarProps } from './sidebar';
import { Tooltip } from '@/components/ui/tooltip';
import { TourProvider } from '@/components/tour/tour-provider';
import { PwaInstallPrompt } from './pwa-install-prompt';

interface Props extends AppSidebarProps {
  children: ReactNode;
  /** The account has already been through the welcome tour (server-side fact). */
  tourSeen: boolean;
}

/**
 * Owns the `.pm-shell` grid + the mobile drawer open/close state so the
 * sidebar can be rendered as a normal grid child (not a Fragment with extra
 * absolutely-positioned siblings that fight the grid).
 */
export function AppShell({ children, tourSeen, ...sidebarProps }: Props) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const destination = `${pathname}?${searchParams.toString()}`;
  const [navOpen, setNavOpen] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const burgerRef = useRef<HTMLButtonElement>(null);

  // Close the drawer the moment navigation lands — adjusted during render (the documented pattern) instead of a setState-only effect (react-hooks/set-state-in-effect).
  const [prevDestination, setPrevDestination] = useState(destination);
  if (prevDestination !== destination) {
    setPrevDestination(destination);
    setNavOpen(false);
  }

  // .pm-main is the scroll container (the shell is fixed-height), so the document
  // never scrolls — reset this column to the top on navigation ourselves, since
  // the browser/Next would otherwise leave the new page scrolled where the last
  // one was.
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    // Next scrolls fragments during layout; this later reset must preserve that destination.
    if (window.location.hash.length > 1) {
      try {
        const fragment = decodeURIComponent(window.location.hash.slice(1));
        const target = document.getElementById(fragment) ?? document.getElementsByName(fragment)[0];
        if (target && main.contains(target)) return;
      } catch {
        // A malformed fragment should still get the ordinary navigation reset.
      }
    }
    main.scrollTo({ top: 0 });
  }, [pathname]);

  return (
    <div className="pm-shell" data-nav={navOpen ? 'open' : 'closed'}>
      <Tooltip label="Open navigation">
        <button
          type="button"
          ref={burgerRef}
          aria-label="Open navigation"
          onClick={() => setNavOpen(true)}
          className="pm-shell-burger"
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          >
            <path d="M4 7h16M4 12h16M4 17h16" />
          </svg>
        </button>
      </Tooltip>
      <div aria-hidden onClick={() => setNavOpen(false)} className="pm-shell-backdrop" />
      <TourProvider initialSeen={tourSeen} cacheKey={sidebarProps.userEmail}>
        <AppSidebar
          {...sidebarProps}
          onCloseNav={() => {
            // Closing the phone drawer moves focus to the menu button you can see,
            // not one left inside the drawer off screen.
            if (navOpen) burgerRef.current?.focus();
            setNavOpen(false);
          }}
        />
        <main
          ref={mainRef}
          className="pm-main"
          data-page={pathname === '/timeline' ? 'activity' : undefined}
        >
          {children}
        </main>
      </TourProvider>
      {/* Mobile-only install affordance — renders null on desktop/standalone. */}
      <PwaInstallPrompt />
    </div>
  );
}
