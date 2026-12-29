'use client';

import { useSyncExternalStore } from 'react';
import Link from 'next/link';
import { RUNTIME_UPDATE_HREF } from '@/lib/cameras/camera-hub';
import { isDesktopCameraSetup } from '@/lib/platform';

function emptySubscribe(): () => void {
  return () => undefined;
}

/**
 * "Update ProcureMate Desktop" for a browser. Inside a Desktop window it renders
 * nothing: there the update is the tray or app-menu action the card's
 * description names, and /desktop (the public download page) would nudge a
 * reinstall instead.
 */
export function RuntimeUpdateLink() {
  const inDesktop = useSyncExternalStore(emptySubscribe, isDesktopCameraSetup, () => false);
  if (inDesktop) return null;
  return (
    <Link href={RUNTIME_UPDATE_HREF} className="pm-btn is-aqua">
      Update ProcureMate Desktop
    </Link>
  );
}
