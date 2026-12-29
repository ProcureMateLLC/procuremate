'use client';

import Link from 'next/link';
import Image from 'next/image';
import { useLinkStatus } from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowCircleUp,
  ClockCounterClockwise,
  House,
  Package,
  ShoppingCart,
  type Icon,
} from '@phosphor-icons/react';
import { signOutCurrentDevice } from '@/components/auth/sign-out-button';
import { useRestockEnabled } from '@/components/buy/restock-access';
import { useTour } from '@/components/tour/tour-provider';
import { Tooltip } from '@/components/ui/tooltip';

const emptySubscribe = () => () => {
  /* the snapshot never changes; nothing to unsubscribe */
};

interface NavItemDef {
  href: string;
  label: string;
  icon: Icon;
  dataTour?: string;
  badge?: number;
}

export interface AppSidebarProps {
  orgName: string;
  userName: string;
  userEmail: string;
  userInitials: string;
  /**
   * The one sidebar badge: distinct products needing a buy or internal move.
   * It comes from `summarizeReorderBoard().attention`, the same decision source
   * as Home and Inventory, so the rail never grows competing queue counters.
   */
  homeAttention: number;
  showPlanUpgrade?: boolean;
}

/**
 * The intentionally small product spine: Home, Inventory, Restock, Activity.
 * Secondary destinations remain reachable from those hubs and the account
 * menu instead of competing for permanent space in the rail.
 */
export function AppSidebar({
  orgName,
  userName,
  userEmail,
  userInitials,
  homeAttention,
  showPlanUpgrade = false,
  onCloseNav,
}: AppSidebarProps & {
  /** Closes the phone drawer (AppShell owns it) when an action stays on this page. */
  onCloseNav?: () => void;
}) {
  const pathname = usePathname();
  const restockEnabled = useRestockEnabled();
  const { start: startTour } = useTour();
  const [menuOpen, setMenuOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  // Close the account menu when navigation lands somewhere new - adjusted
  // during render (the documented pattern) rather than via a setState-only
  // effect (react-hooks/set-state-in-effect).
  const [prevPathname, setPrevPathname] = useState(pathname);
  if (prevPathname !== pathname) {
    setPrevPathname(pathname);
    setMenuOpen(false);
  }

  // The stored rail preference is the base value (server snapshot: expanded);
  // this session's toggles override it without a mount effect.
  const storedCollapsed = useSyncExternalStore(
    emptySubscribe,
    () => {
      try {
        return window.localStorage.getItem('pm-side-collapsed') === '1';
      } catch {
        return false;
      }
    },
    () => false,
  );
  const [collapsedOverride, setCollapsedOverride] = useState<boolean | null>(null);
  const collapsed = collapsedOverride ?? storedCollapsed;

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsedOverride(next);
    try {
      window.localStorage.setItem('pm-side-collapsed', next ? '1' : '0');
    } catch {
      // The rail still works when storage is unavailable.
    }
  };

  useEffect(() => {
    if (!menuOpen) return;
    const closeOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', closeOutside);
    return () => document.removeEventListener('mousedown', closeOutside);
  }, [menuOpen]);

  const items: NavItemDef[] = [
    { href: '/dashboard', label: 'Home', icon: House, badge: homeAttention },
    { href: '/inventory', label: 'Inventory', icon: Package, dataTour: 'nav-inventory' },
    { href: '/buy', label: 'Restock', icon: ShoppingCart },
    { href: '/timeline', label: 'Activity', icon: ClockCounterClockwise },
  ];

  return (
    <aside className={collapsed ? 'pm-side is-collapsed' : 'pm-side'}>
      <Tooltip label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
        <button
          type="button"
          className="pm-side-toggle"
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          onClick={toggleCollapsed}
        >
          <CollapseChevron collapsed={collapsed} />
        </button>
      </Tooltip>

      <Link href="/dashboard" className="pm-logo" aria-label="ProcureMateAI home">
        {collapsed ? (
          <Image
            src="/brand/icon-aqua.png"
            alt="ProcureMateAI"
            className="pm-logo-mark"
            width={26}
            height={26}
            priority
          />
        ) : (
          <Image
            src="/brand/wordmark-ai-navy.png"
            alt="ProcureMateAI"
            className="pm-logo-wordmark"
            width={180}
            height={36}
            priority
          />
        )}
      </Link>

      <nav className="pm-side-scroll" aria-label="Primary navigation">
        {items.map((item) =>
          item.href === '/buy' && !restockEnabled ? (
            <Tooltip
              key={item.href}
              label={
                collapsed
                  ? 'Restock — coming soon'
                  : "Restock isn't switched on for your workspace yet"
              }
              side="right"
            >
              <div
                className="pm-nav-item is-disabled"
                aria-disabled="true"
                aria-label="Restock — coming soon"
              >
                <span className="pm-nav-icon">
                  <ShoppingCart size={18} weight="regular" />
                </span>
                <span className="pm-nav-label">Restock</span>
                <span className="pm-nav-soon" aria-hidden>
                  Soon
                </span>
              </div>
            </Tooltip>
          ) : (
            <NavRow
              key={item.href}
              item={item}
              active={isPrimaryNavActive(pathname, item.href)}
              collapsed={collapsed}
            />
          ),
        )}
      </nav>

      {showPlanUpgrade && (
        <Tooltip label="Upgrade to Pro" side="right">
          <Link
            href="/settings?tab=billing&plan=pro"
            className="pm-nav-item"
            aria-label="Upgrade to Pro"
            onClick={() => setMenuOpen(false)}
          >
            <span className="pm-nav-icon">
              <ArrowCircleUp size={18} weight="regular" />
            </span>
            <span className="pm-nav-label">Upgrade to Pro</span>
          </Link>
        </Tooltip>
      )}

      <div className="relative" ref={menuRef}>
        <button
          ref={menuButtonRef}
          type="button"
          onClick={() => setMenuOpen((open) => !open)}
          className={`pm-side-foot w-full text-left ${menuOpen ? 'is-open' : ''}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`Open account menu for ${userName}, ${orgName}`}
        >
          <div className="pm-avatar">{userInitials.charAt(0)}</div>
          <div className="min-w-0">
            <div className="pm-side-foot-name truncate">{userName}</div>
            <div className="pm-side-foot-email truncate">{orgName}</div>
          </div>
          <CaretRight className="pm-side-foot-chev" />
        </button>
        {menuOpen ? (
          <div className="pm-account-menu" role="menu">
            <div className="pm-account-menu-meta">
              <span className="pm-account-menu-name">{userName}</span>
              <span className="pm-account-menu-email">{userEmail}</span>
            </div>
            <div className="pm-account-menu-divider" />
            <Link
              href="/settings"
              className="pm-account-menu-item"
              role="menuitem"
              onClick={() => setMenuOpen(false)}
            >
              Settings
            </Link>
            <Link
              href="/settings?tab=billing"
              className="pm-account-menu-item"
              role="menuitem"
              onClick={() => setMenuOpen(false)}
            >
              Billing & plan
            </Link>
            <Link
              href="/settings/ai-usage"
              className="pm-account-menu-item"
              role="menuitem"
              onClick={() => setMenuOpen(false)}
            >
              AI credit
            </Link>
            <Link
              href="/readme"
              className="pm-account-menu-item"
              role="menuitem"
              onClick={() => setMenuOpen(false)}
            >
              Help
            </Link>
            <button
              type="button"
              className="pm-account-menu-item"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                // This item goes away with the menu, so the hints hand focus back to
                // the menu button; on a phone the drawer closes to show Home and
                // AppShell moves focus to the drawer's button instead.
                menuButtonRef.current?.focus();
                onCloseNav?.();
                startTour();
              }}
            >
              Replay hints
            </button>
            <div className="pm-account-menu-divider" />
            <button
              type="button"
              className="pm-account-menu-item is-danger"
              role="menuitem"
              disabled={signingOut}
              onClick={() => {
                setSigningOut(true);
                setSignOutFailed(false);
                void signOutCurrentDevice().catch(() => {
                  setSigningOut(false);
                  setSignOutFailed(true);
                });
              }}
            >
              {signingOut ? 'Logging out…' : 'Log out'}
            </button>
            {signOutFailed && (
              <p role="alert" className="text-sm text-destructive">
                Could not log out. Check your connection and try again.
              </p>
            )}
          </div>
        ) : null}
      </div>
    </aside>
  );
}

function NavRow({
  item,
  active,
  collapsed,
}: {
  item: NavItemDef;
  active: boolean;
  collapsed: boolean;
}) {
  const accessibleLabel =
    item.badge !== undefined && item.badge > 0
      ? `${item.label}, ${item.badge} items need attention`
      : item.label;

  return (
    <Tooltip label={collapsed ? item.label : ''} side="right">
      <Link
        href={item.href}
        // Consent, counts and purchases can change while another screen is open.
        // A full prefetch keeps that earlier Restock snapshot for five minutes.
        prefetch={item.href !== '/buy'}
        data-tour={item.dataTour}
        className={`pm-nav-item ${active ? 'is-active' : ''}`}
        aria-current={active ? 'page' : undefined}
        aria-label={accessibleLabel}
      >
        <NavRowInner item={item} active={active} />
      </Link>
    </Tooltip>
  );
}

function NavRowInner({ item, active }: { item: NavItemDef; active: boolean }) {
  const status = useLinkStatus();
  const Glyph = item.icon;
  return (
    <>
      <span className="pm-nav-icon">
        <Glyph size={18} weight={active ? 'fill' : 'regular'} />
      </span>
      <span className="pm-nav-label">{item.label}</span>
      {item.badge !== undefined && item.badge > 0 ? (
        <span className="pm-nav-count" aria-label={`${item.badge} items need attention`}>
          {item.badge}
        </span>
      ) : null}
      {status.pending ? <span className="pm-spinner pm-nav-spinner" aria-hidden /> : null}
    </>
  );
}

const PRIMARY_ROUTE_FAMILIES: Record<string, readonly string[]> = {
  '/dashboard': ['/dashboard', '/requests', '/camera'],
  '/inventory': ['/inventory', '/locations'],
  '/buy': ['/buy', '/restock', '/receiving', '/orders'],
  '/timeline': ['/timeline', '/history', '/reports', '/savings'],
};

/**
 * Every secondary workflow inherits its primary product door. This keeps
 * the rail useful as orientation, not merely as links: a room is
 * still Inventory, a camera is part of Home, and a report is still Activity.
 */
export function isPrimaryNavActive(pathname: string, href: string): boolean {
  const family = PRIMARY_ROUTE_FAMILIES[href] ?? [href];
  return family.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function CollapseChevron({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 256 256"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
      className={collapsed ? 'pm-collapse-chevron is-collapsed' : 'pm-collapse-chevron'}
    >
      <path d="M165.66,202.34a8,8,0,0,1-11.32,11.32l-80-80a8,8,0,0,1,0-11.32l80-80a8,8,0,0,1,11.32,11.32L91.31,128Z" />
    </svg>
  );
}

function CaretRight({ className }: { className?: string }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 256 256"
      fill="currentColor"
      className={className}
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M181.66,133.66l-80,80a8,8,0,0,1-11.32-11.32L164.69,128,90.34,53.66a8,8,0,0,1,11.32-11.32l80,80A8,8,0,0,1,181.66,133.66Z" />
    </svg>
  );
}
