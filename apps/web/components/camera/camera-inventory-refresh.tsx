'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useDesktopWindowShown } from '@/components/desktop/use-desktop-window-shown';

const REFRESH_INTERVAL_MS = 15_000;

/**
 * Keep server-rendered inventory actions in step with camera results without
 * making every card own a second client-side data model. Refreshes pause when
 * the tab is hidden, the browser is offline, or Desktop says its window is
 * minimized or in the tray (its page never reads as hidden; each refresh renders
 * the whole page again). A reconnect is not proof that the displayed data is
 * current: only a newer server snapshot clears the notice.
 */
export function CameraInventoryRefresh({ snapshotAt }: { snapshotAt: number }) {
  const router = useRouter();
  const shown = useDesktopWindowShown();
  const hiddenByDesktop = useRef(false);
  const [connection, setConnection] = useState<{
    online: boolean;
    staleAt: number | null;
  }>({ online: true, staleAt: null });

  useEffect(() => {
    const syncConnection = () => {
      const online = navigator.onLine;
      setConnection((previous) =>
        previous.online === online ? previous : { online, staleAt: snapshotAt },
      );
    };
    const refreshIfVisible = () => {
      syncConnection();
      if (shown === true && document.visibilityState === 'visible' && navigator.onLine)
        router.refresh();
    };
    // Back on screen after Desktop hid it: read the latest now, as a returning tab does.
    if (shown === true && hiddenByDesktop.current) refreshIfVisible();
    hiddenByDesktop.current = shown === false;
    syncConnection();
    const interval = window.setInterval(refreshIfVisible, REFRESH_INTERVAL_MS);
    document.addEventListener('visibilitychange', refreshIfVisible);
    window.addEventListener('offline', syncConnection);
    window.addEventListener('online', refreshIfVisible);
    window.addEventListener('focus', refreshIfVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refreshIfVisible);
      window.removeEventListener('offline', syncConnection);
      window.removeEventListener('online', refreshIfVisible);
      window.removeEventListener('focus', refreshIfVisible);
    };
  }, [router, snapshotAt, shown]);

  if (connection.online && (connection.staleAt === null || snapshotAt > connection.staleAt))
    return null;

  return (
    <div className="pm-shell-banner cam-refresh-notice" role="status">
      <div className="pm-shell-banner-msg">
        <strong>{connection.online ? 'Checking the latest status…' : "You're offline"}</strong>
        <div className="pm-shell-banner-note">
          Camera status and inventory below are the last loaded information.{' '}
          {connection.online
            ? 'This notice clears when the latest information arrives.'
            : 'Reconnect to get updates automatically.'}
        </div>
      </div>
      {connection.online ? (
        <button type="button" className="pm-btn" onClick={() => router.refresh()}>
          Try again
        </button>
      ) : null}
    </div>
  );
}
