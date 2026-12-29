'use client';

import { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { isLegacyUnsignedMacDesktop } from '@/lib/platform';

export const LEGACY_MAC_REINSTALL_URL =
  'https://www.procuremateai.com/desktop?legacy-mac=1#mac-v1-reinstall';

/**
 * The public 1.0.0 Mac shell loads the live web product and exposes
 * getAppVersion. Its unsigned native updater cannot cross into the first
 * signed release, so the live product must give that exact shell a manual,
 * one-time escape hatch.
 */
export function LegacyMacUpgradeBanner() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const desktop = window.electronAPI;
    if (desktop?.platform !== 'darwin') return;
    let active = true;
    void desktop
      .getAppVersion()
      .then((version) => {
        if (active && isLegacyUnsignedMacDesktop(desktop.platform, version)) setVisible(true);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  if (!visible) return null;

  return (
    <aside className="pm-legacy-mac-upgrade" role="alert" data-legacy-mac-upgrade="v1.0.0">
      <TriangleAlert aria-hidden="true" />
      <p>
        <strong>One-time Mac update required.</strong> ProcureMate 1.0.0 was unsigned and cannot
        update itself. Install the signed app once. Your ProcureMate inventory and history stay in
        place; because 1.0.0 used an older camera runtime, expect to pair this Mac and reconnect its
        cameras once.
      </p>
      <a href={LEGACY_MAC_REINSTALL_URL} target="_blank" rel="noreferrer">
        Open reinstall steps
      </a>
    </aside>
  );
}
