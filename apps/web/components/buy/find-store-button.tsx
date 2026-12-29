'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { UPSTREAM_QUOTA_MESSAGE } from '@/lib/api/upstream-quota';

/**
 * Per-item price research for a card with no vendors yet (POST
 * /api/inventory/[id]/find-prices), then a refresh so any stores it found render
 * on the card. The vendor-less Shop card used to open the Compare-stores modal,
 * which could only report "no stores linked" with no way to link one — this is
 * the action that actually resolves that dead end.
 *
 * Same fetch/pending/refresh shape as FindSavingsButton, but scoped to one item
 * and reporting failures through the shared toast (the card has no room for
 * inline status). Owner/manager only on the server; staff get a 403 surfaced here.
 */
export function FindStoreButton({
  itemId,
  label = 'Research prices',
  className = 'rcard-find',
  onSearchOtherStores,
}: {
  itemId: string;
  /** Copy override — a card that already has ONE store is asking for MORE. */
  label?: string;
  /** Style override, so the same action can read as a quiet inline nudge. */
  className?: string;
  /**
   * The store catalogue search for this item. When web research is over its
   * quota, that search still works (it does not use the research provider),
   * so the refusal offers it instead of only sending the person to settings.
   */
  onSearchOtherStores?: () => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    try {
      const res = await fetch(`/api/inventory/${itemId}/find-prices`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      const body = (await res.json().catch(() => ({}))) as {
        data?: { offers?: unknown[] };
        error?: { message?: string; code?: string };
      };
      if (!res.ok) {
        // respond.ts fail() shape is { ok:false, error:{ message, code } }.
        if (body.error?.code === 'upstream_quota') {
          toast.show({
            variant: 'error',
            title: body.error.message ?? UPSTREAM_QUOTA_MESSAGE,
            action: onSearchOtherStores
              ? { label: 'Search stores', onClick: onSearchOtherStores }
              : { label: 'Add a vendor', onClick: () => router.push('/settings?tab=vendors') },
          });
          return;
        }
        toast.error(body.error?.message ?? 'Could not research prices');
        return;
      }
      const found = body.data?.offers?.length ?? 0;
      if (found > 0) {
        toast.success(`Found ${found} ${found === 1 ? 'store' : 'stores'}`);
      } else {
        toast.info('No stores found yet', 'Try again later or add a seller manually.');
      }
      router.refresh();
    } catch {
      toast.error('Network error — please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <button type="button" className={className} onClick={() => void run()} disabled={busy}>
      {busy ? 'Researching prices…' : label}
    </button>
  );
}
