'use client';

import { useCallback } from 'react';
import { useToast } from '@/components/ui/toast';

/**
 * POST a request action, surface any failure as a toast, and return the response `data`
 * on success (or `null` on failure). Shared by the approver ledger and the compose
 * launcher so a failed approve and a failed ask report the same way — one place decides
 * what "it didn't go through" looks like. Callers that only care whether it worked can
 * treat the result as truthy/falsy; callers that need the payload (e.g. the compose
 * launcher, to report a partial send) read the returned object.
 */
export function useRequestPost(): (
  url: string,
  body: unknown,
) => Promise<Record<string, unknown> | null> {
  const toast = useToast();
  return useCallback(
    async (url, body) => {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const payload = (await res.json().catch(() => null)) as {
          ok?: boolean;
          data?: Record<string, unknown>;
          error?: { message?: string };
        } | null;
        if (!res.ok || !payload?.ok) {
          throw new Error(payload?.error?.message ?? 'That did not go through. Please try again.');
        }
        // Always an object on success, so the truthy-check callers keep working.
        return payload.data ?? {};
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
        return null;
      }
    },
    [toast],
  );
}
