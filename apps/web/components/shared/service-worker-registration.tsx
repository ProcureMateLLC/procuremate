'use client';

import { useEffect } from 'react';

export function ServiceWorkerRegistration() {
  useEffect(() => {
    if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
    // The installed shell loads the live web product. A PWA worker can keep
    // serving an older deployment, so cleanup and registration share one gate.
    if (navigator.userAgent.includes('Electron')) {
      void navigator.serviceWorker
        .getRegistrations()
        .then((registrations) =>
          Promise.all(registrations.map((registration) => registration.unregister())),
        )
        .catch((error: unknown) => console.warn('Desktop service worker cleanup failed', error));
      return;
    }
    // Vercel redirects every apex-domain path to www, including /sw.js.
    // A restored/cached apex page can still execute JS before navigation.
    // Workers cannot follow this redirect or register a different origin's URL.
    if (window.location.hostname === 'procuremateai.com') return;

    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((error: unknown) => {
      // Offline startup can reuse the existing worker. Real registration errors
      // stay visible in diagnostics, without becoming unhandled rejections.
      if (navigator.onLine) console.warn('Service worker registration failed', error);
    });
  }, []);

  return null;
}
