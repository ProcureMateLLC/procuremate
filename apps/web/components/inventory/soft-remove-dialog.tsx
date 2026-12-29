'use client';
import { useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

interface Props {
  /** Stock rows to remove — one id, or every per-room row of a multi-room item. */
  itemIds: string[];
  itemName: string;
  cascadedRecsCount: number;
  onClose: () => void;
}

export function SoftRemoveDialog({ itemIds, itemName, cascadedRecsCount, onClose }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // A multi-row removal can partially fail; retries target only the rows still
  // standing so an already-removed row can't turn the retry into an error.
  const [remaining, setRemaining] = useState(itemIds);
  const [removedSoFar, setRemovedSoFar] = useState<string[]>([]);

  // The removal commits immediately; the toast that follows offers a real Undo
  // (restore_inventory_item). The old flow deferred the DELETE until an undo
  // window elapsed, so navigating away within it silently cancelled the removal.
  const submit = async () => {
    setBusy(true);
    setFailed(false);
    const trimmed = reason.trim();
    const results = await Promise.all(
      remaining.map((id) =>
        fetch(`/api/inventory/${id}`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(trimmed ? { reason: trimmed } : {}),
          cache: 'no-store',
        })
          .then((r) => r.ok)
          .catch(() => false),
      ),
    );
    const removed = [...removedSoFar, ...remaining.filter((_, i) => results[i])];
    const stillStanding = remaining.filter((_, i) => !results[i]);
    if (stillStanding.length > 0) {
      setRemovedSoFar(removed);
      setRemaining(stillStanding);
      setBusy(false);
      setFailed(true);
      return;
    }
    // Room lists share this dialog with Inventory. Stay in that list and keep
    // its context; only a removed item's detail needs to return to Inventory.
    const stayInList = pathname === '/inventory' || /^\/locations\/[^/]+$/.test(pathname);
    const params = new URLSearchParams(stayInList ? search.toString() : undefined);
    params.set('undo', removed.join(','));
    params.set('undoName', itemName);
    params.set('cascaded', String(cascadedRecsCount));
    router.push(`${stayInList ? pathname : '/inventory'}?${params.toString()}`, { scroll: false });
    onClose();
  };

  const close = () => {
    // Rows removed before a partial failure are really gone — refresh so the
    // list doesn't keep showing them.
    if (removedSoFar.length > 0) router.refresh();
    onClose();
  };

  return (
    <div
      onClick={busy ? undefined : close}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,.42)',
        zIndex: 60,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="pm-card"
        style={{ width: '100%', maxWidth: 440, padding: 22, background: 'var(--pm-card-bg, #fff)' }}
      >
        <h3 style={{ margin: '0 0 10px' }}>Remove {itemName}?</h3>
        <p style={{ fontSize: 13, color: 'var(--pm-ink-2)', margin: '0 0 14px' }}>
          {itemIds.length > 1 ? `This removes it from ${itemIds.length} locations. ` : ''}
          {cascadedRecsCount > 0
            ? `This cancels ${cascadedRecsCount} active reorder suggestion${cascadedRecsCount === 1 ? '' : 's'}.`
            : 'The item will be hidden from inventory and any pending recommendations cancelled.'}
        </p>

        <label
          style={{
            display: 'block',
            fontSize: 12,
            color: 'var(--pm-ink-3)',
            textTransform: 'uppercase',
            letterSpacing: '.08em',
            fontWeight: 700,
            marginBottom: 6,
          }}
        >
          Reason (optional)
        </label>
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. switched brands"
          style={{
            width: '100%',
            padding: '10px 12px',
            border: '1px solid var(--pm-line)',
            borderRadius: 8,
            fontSize: 14,
          }}
        />

        {failed && (
          <p style={{ fontSize: 13, color: 'var(--pm-err)', margin: '10px 0 0' }}>
            {removedSoFar.length > 0
              ? `Removed ${removedSoFar.length} of ${itemIds.length} locations — couldn't remove the rest. Try again.`
              : `Couldn't remove ${itemName} — try again.`}
          </p>
        )}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 18 }}>
          <button type="button" className="pm-btn" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="pm-btn is-primary"
            onClick={() => void submit()}
            disabled={busy}
          >
            {busy ? 'Removing…' : failed ? 'Try again' : 'Remove'}
          </button>
        </div>
      </div>
    </div>
  );
}
