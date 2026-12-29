'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

interface Props {
  /** Stock rows that were removed (already committed) — restorable as a unit. */
  itemIds: string[];
  itemName: string;
  cascadedRecsCount: number;
}

/**
 * Shown right after a soft-remove has COMMITTED. Undo restores the removed
 * rows via restore_inventory_item; otherwise the toast just dismisses itself.
 * (The old version deferred the DELETE until this toast survived 5s mounted,
 * so any navigation within the window silently cancelled the removal.)
 */
export function UndoToast({ itemIds, itemName, cascadedRecsCount }: Props) {
  const router = useRouter();
  const search = useSearchParams();
  const [state, setState] = useState<'removed' | 'restoring' | 'restored' | 'error'>('removed');
  const [restoredCount, setRestoredCount] = useState(0);

  // The dismiss timer outlives renders, so read the querystring through a ref —
  // a snapshot from the arming render would revert filter changes made while
  // the toast was up.
  const searchRef = useRef(search);
  useEffect(() => {
    searchRef.current = search;
  }, [search]);
  const clearUndoParams = useCallback(() => {
    const next = new URLSearchParams(searchRef.current.toString());
    next.delete('undo');
    next.delete('undoName');
    next.delete('cascaded');
    router.replace(`?${next.toString()}`, { scroll: false });
  }, [router]);

  // Auto-dismiss: a long window while Undo is offered, a short one once the
  // outcome is settled. Nothing is lost if we unmount early — the removal has
  // already committed, so this timer only tidies the URL. Entering 'restoring'
  // re-runs the effect, and its cleanup cancels the pending dismiss.
  useEffect(() => {
    if (state === 'restoring') return;
    const timer = setTimeout(clearUndoParams, state === 'removed' ? 8000 : 4000);
    return () => clearTimeout(timer);
  }, [state, clearUndoParams]);

  const undo = async () => {
    setState('restoring');
    const results = await Promise.all(
      itemIds.map((id) =>
        fetch(`/api/inventory/${id}/restore`, { method: 'POST', cache: 'no-store' })
          .then((r) => r.ok)
          .catch(() => false),
      ),
    );
    const okCount = results.filter(Boolean).length;
    setRestoredCount(okCount);
    setState(okCount === itemIds.length ? 'restored' : 'error');
    router.refresh();
  };

  const cascadeText =
    cascadedRecsCount > 0
      ? ` · cancels ${cascadedRecsCount} reorder suggestion${cascadedRecsCount === 1 ? '' : 's'}`
      : '';

  return (
    <div
      role="status"
      style={{
        position: 'fixed',
        bottom: 24,
        left: '50%',
        transform: 'translateX(-50%)',
        // Fixed dark snackbar in both themes. (--pm-ink inverts to near-white in
        // dark mode, which made this white-text toast invisible.)
        background: 'var(--pm-navy-900, #061128)',
        color: '#fff',
        padding: '12px 18px',
        borderRadius: 8,
        display: 'flex',
        alignItems: 'center',
        gap: 16,
        fontSize: 14,
        zIndex: 80,
        boxShadow: 'var(--pm-lift-overlay)',
        maxWidth: 'calc(100vw - 32px)',
      }}
    >
      {state === 'removed' ? (
        <>
          <span>
            Removed {itemName}
            {cascadeText}
          </span>
          <button
            type="button"
            onClick={() => void undo()}
            style={{
              background: 'transparent',
              border: '1px solid rgba(255,255,255,.4)',
              color: '#fff',
              padding: '6px 14px',
              borderRadius: 6,
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            Undo
          </button>
        </>
      ) : state === 'restoring' ? (
        <span>Restoring {itemName}…</span>
      ) : state === 'restored' ? (
        <span>Restored {itemName}</span>
      ) : restoredCount > 0 ? (
        <span>
          Restored {itemName} in {restoredCount} of {itemIds.length} locations — couldn&apos;t
          restore the rest
        </span>
      ) : (
        <span>Couldn&apos;t restore {itemName}</span>
      )}
    </div>
  );
}
