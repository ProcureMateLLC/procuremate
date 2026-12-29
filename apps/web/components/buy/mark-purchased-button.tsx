'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * "Mark purchased" — the one action on an approved order (accepted → awaiting
 * receipt). Purchase is always a human step; this just records that it happened.
 *
 * Posts to /api/recommendations/[id]/mark-purchased (rec_lifecycle_mark_purchased
 * RPC). Owner/manager only — a 403 surfaces a calm role note.
 */
export function MarkPurchasedButton({ recId }: { recId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const markPurchased = async () => {
    setBusy(true);
    setNote(null);
    let res: Response;
    try {
      res = await fetch(`/api/recommendations/${recId}/mark-purchased`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
      });
    } catch {
      setNote('Network error — try again');
      setBusy(false);
      return;
    }
    setBusy(false);
    if (res.status === 403) {
      setNote("Your role can't do this");
      return;
    }
    if (!res.ok) {
      setNote('Something went wrong — try again');
      return;
    }
    router.refresh();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-end' }}>
      <button
        type="button"
        className="pm-btn is-sm"
        disabled={busy}
        onClick={() => void markPurchased()}
      >
        {busy ? 'Saving…' : 'Mark purchased'}
      </button>
      {note ? <span style={{ fontSize: 11, color: 'var(--pm-ink-3)' }}>{note}</span> : null}
    </div>
  );
}
