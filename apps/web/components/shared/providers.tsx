'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ToastProvider } from '@/components/ui/toast';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog';
import { LegacyMacUpgradeBanner } from '@/components/desktop/legacy-mac-upgrade-banner';

export function Providers({ children }: { children: React.ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            refetchOnWindowFocus: false,
            retry: 1,
          },
        },
      }),
  );

  useEffect(() => {
    const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
    if (!key) return;
    void import('posthog-js').then(({ default: posthog }) => {
      if ((posthog as unknown as { __loaded?: boolean }).__loaded) return;
      posthog.init(key, {
        api_host: process.env.NEXT_PUBLIC_POSTHOG_HOST ?? 'https://us.i.posthog.com',
        capture_pageview: true,
        capture_pageleave: true,
        autocapture: true,
        // Honor the browser Do-Not-Track signal, and only create a person
        // profile once a user is identified (anonymous events don't spawn
        // profiles). Minimum-viable privacy posture for a product that renders
        // invoice/inventory PII.
        respect_dnt: true,
        person_profiles: 'identified_only',
      });
    });
  }, []);

  return (
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ConfirmDialogProvider>
          <LegacyMacUpgradeBanner />
          {children}
        </ConfirmDialogProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}
