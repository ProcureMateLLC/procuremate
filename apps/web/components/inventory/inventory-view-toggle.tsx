'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useTransition } from 'react';
import { INVENTORY_VIEW_COOKIE, type InventoryView } from '@/lib/inventory/view-preference';

/**
 * How you read your stock: by room, or by item.
 *
 * Drives the `?view=` param so the page stays a Server Component, and writes a
 * cookie so returning to /inventory lands on the same view. The cookie is the
 * load-bearing part: the choice has to be known on the SERVER, before render,
 * or a localStorage toggle would flash the wrong view on every page load.
 */
export function InventoryViewToggle({ view }: { view: InventoryView }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [, startTransition] = useTransition();

  const select = (next: InventoryView) => {
    if (next === view) return;
    document.cookie = `${INVENTORY_VIEW_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
    let params: URLSearchParams;
    if (next === 'list') {
      params = new URLSearchParams(searchParams.toString());
      params.set('view', 'list');
    } else {
      // Into the room view: it only honors the building scope, so drop the
      // list-only filters (tab/location/category/search). Otherwise they lurk
      // invisibly and reappear — as a surprise filter — on the way back.
      params = new URLSearchParams();
      const building = searchParams.get('building');
      if (building) params.set('building', building);
      params.set('view', 'room');
    }
    const qs = params.toString();
    startTransition(() => router.replace(qs ? `/inventory?${qs}` : '/inventory'));
  };

  // Toggle buttons, not tabs. The markup this replaces used role="tablist" /
  // role="tab" without any element having role="tabpanel", which is an
  // incomplete tab pattern: assistive tech announces "tab 1 of 2" and then
  // looks for a panel that does not exist. These swap the whole page via the
  // URL, so they are pressed-state buttons.
  return (
    <div className="inv-view-toggle" role="group" aria-label="Inventory view">
      <button
        type="button"
        aria-pressed={view === 'room'}
        className={view === 'room' ? 'is-active' : ''}
        onClick={() => select('room')}
      >
        By room
      </button>
      <button
        type="button"
        aria-pressed={view === 'list'}
        className={view === 'list' ? 'is-active' : ''}
        onClick={() => select('list')}
      >
        By item
      </button>
    </div>
  );
}
