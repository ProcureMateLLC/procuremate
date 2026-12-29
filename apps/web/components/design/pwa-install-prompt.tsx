'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import Image from 'next/image';

/**
 * Mobile-only PWA install affordance (Phase 0 mobile hardening).
 *
 * Renders NOTHING on desktop, when already installed (standalone display mode),
 * when the viewport is wider than the mobile drawer breakpoint, or when the
 * browser hasn't offered installation — so the desktop app shell is byte-for-byte
 * unchanged. Two surfaces:
 *  - Android / Chromium: captures the `beforeinstallprompt` event and shows an
 *    "Install app" chip that calls `prompt()` on tap.
 *  - iOS Safari (which never fires `beforeinstallprompt`): shows a one-line
 *    "Add to Home Screen" hint, since iOS only installs via the Share sheet.
 *
 * Updates are intentionally NOT surfaced here: the service worker is built with
 * `skipWaiting` (next.config.js), so a new build activates on the next load
 * automatically — there is no waiting worker to prompt about, and forcing a
 * reload would interrupt the user mid-task.
 *
 * Dismissals persist in localStorage so we never nag.
 */

/** Minimal shape of the non-standard beforeinstallprompt event (not in lib.dom). */
interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  prompt: () => Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const DISMISS_KEY = 'pm-pwa-install-dismissed';
/** Matches the sidebar's off-canvas drawer breakpoint in design.css (≤900px). */
const MOBILE_QUERY = '(max-width: 900px)';

/** matchMedia guarded for environments that lack it (jsdom / SSR). */
function mediaMatches(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(query).matches;
}

function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  // iOS exposes navigator.standalone; everyone else uses the display-mode media query.
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return mediaMatches('(display-mode: standalone)') || nav.standalone === true;
}

function isIos(): boolean {
  if (typeof window === 'undefined') return false;
  return /iphone|ipad|ipod/i.test(window.navigator.userAgent);
}

const emptySubscribe = () => () => {
  /* the snapshot never changes; nothing to unsubscribe */
};

/** Installed, or dismissed on a previous visit → never show. Server snapshot
 *  says suppressed, so SSR and the hydration render agree (hidden). */
function readSuppressed(): boolean {
  if (isStandalone()) return true;
  try {
    return window.localStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    /* localStorage may be unavailable (private mode) — fall through. */
    return false;
  }
}

const subscribeToMobileQuery = (onChange: () => void) => {
  if (typeof window.matchMedia !== 'function') {
    return () => {
      /* nothing to unsubscribe */
    };
  }
  const mql = window.matchMedia(MOBILE_QUERY);
  mql.addEventListener('change', onChange);
  return () => mql.removeEventListener('change', onChange);
};

export function PwaInstallPrompt() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  // Set by the appinstalled listener; folded into the render gate below.
  const [installedNow, setInstalledNow] = useState(false);
  const [dismissedNow, setDismissedNow] = useState(false);

  // Environment facts are store reads, not mount-effect state syncs
  // (react-hooks/set-state-in-effect): prior dismissal / standalone install,
  // the mobile drawer breakpoint (so the affordance never appears on desktop,
  // where beforeinstallprompt can also fire), and the iOS Share-sheet case.
  const suppressed = useSyncExternalStore(emptySubscribe, readSuppressed, () => true);
  const isMobile = useSyncExternalStore(
    subscribeToMobileQuery,
    () =>
      typeof window.matchMedia === 'function' ? window.matchMedia(MOBILE_QUERY).matches : false,
    () => false,
  );
  const onIos = useSyncExternalStore(emptySubscribe, isIos, () => false);

  useEffect(() => {
    // Android/Chromium: stash the event so we can trigger the prompt on demand.
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferred(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);

    // Hide once the app gets installed.
    const onInstalled = () => {
      setDeferred(null);
      setInstalledNow(true);
    };
    window.addEventListener('appinstalled', onInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  // iOS never fires beforeinstallprompt — show the Share-sheet hint instead.
  const showIosHint = onIos && !installedNow;
  const dismissed = suppressed || dismissedNow || installedNow;

  function dismiss() {
    setDismissedNow(true);
    try {
      window.localStorage.setItem(DISMISS_KEY, '1');
    } catch {
      /* ignore */
    }
  }

  async function install() {
    if (!deferred) return;
    await deferred.prompt();
    const { outcome } = await deferred.userChoice;
    setDeferred(null);
    if (outcome === 'accepted') dismiss();
  }

  // Desktop, wide viewport, already installed, dismissed, or nothing to offer → render nothing.
  if (dismissed || !isMobile) return null;
  const canPrompt = deferred !== null;
  if (!canPrompt && !showIosHint) return null;

  return (
    <div
      role="dialog"
      aria-label="Install ProcureMate"
      style={{
        position: 'fixed',
        left: 12,
        right: 12,
        bottom: 'calc(12px + env(safe-area-inset-bottom))',
        zIndex: 55, // below the open drawer (z-70) and its backdrop (z-65)
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '12px 14px',
        borderRadius: 14,
        border: '1px solid var(--pm-line)',
        background: 'var(--pm-elev)',
        color: 'var(--pm-ink)',
        boxShadow: 'var(--pm-shadow-lg)',
      }}
    >
      <Image
        src="/icons/icon-96x96.png"
        alt=""
        width={36}
        height={36}
        style={{ borderRadius: 9, flex: '0 0 auto' }}
      />
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 13.5, fontWeight: 700 }}>Install ProcureMate</div>
        <div style={{ fontSize: 12, color: 'var(--pm-ink-2)', marginTop: 2 }}>
          {canPrompt
            ? 'Add it to your home screen for full-screen, offline-ready access.'
            : 'Tap the Share button, then “Add to Home Screen.”'}
        </div>
      </div>
      {canPrompt && (
        <button type="button" className="pm-btn is-aqua" onClick={() => void install()}>
          Install
        </button>
      )}
      <button
        type="button"
        aria-label="Dismiss"
        onClick={dismiss}
        style={{
          flex: '0 0 auto',
          width: 30,
          height: 30,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: 8,
          border: '1px solid var(--pm-line)',
          background: 'transparent',
          color: 'var(--pm-ink-2)',
          cursor: 'pointer',
        }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
}
