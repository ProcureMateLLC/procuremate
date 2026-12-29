'use client';

import { useSyncExternalStore } from 'react';
import { isDesktopCameraSetup } from '@/lib/platform';

const subscribe = () => () => undefined;
const getServerSnapshot = () => false;
// This only selects sign-in UI. A setup window has no native IPC; its Electron
// user agent must still prevent offering an unsupported embedded Google flow.
const getSnapshot = () => isDesktopCameraSetup() || /\bElectron\//.test(navigator.userAgent);

export function useDesktopAuth(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
