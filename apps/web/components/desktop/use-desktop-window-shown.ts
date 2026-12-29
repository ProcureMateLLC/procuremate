'use client';

import { useEffect, useState } from 'react';

/**
 * Whether the Desktop window showing this page is on screen. Desktop keeps background
 * throttling off so its bell keeps polling from the tray, so a minimized or hidden
 * window never reads as hidden to the page (`document.hidden` stays false). From
 * Desktop 1.1.68 the window says when it is minimized, hidden or restored. A browser,
 * or an older Desktop, cannot say and answers true: page visibility decides there.
 *
 * Null until a Desktop that says has answered, so a window that starts in the tray
 * reads nothing. Polls that exist only for someone looking pause unless this is true.
 */
export function useDesktopWindowShown(): boolean | null {
  const [shown, setShown] = useState<boolean | null>(null);
  useEffect(() => {
    const update = (value: boolean) => setShown(value);
    const api = window.electronAPI;
    if (!api?.onWindowVisibility) {
      update(true);
      return;
    }
    return api.onWindowVisibility(update);
  }, []);
  return shown;
}
