'use client';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { filterMergeTargets, type MergeTarget } from '@/lib/inventory/merge-targets';
import type { ScoredItem } from '@/lib/inventory/duplicate-candidates';

interface Props {
  /** The row being merged AWAY (the loser). */
  itemId: string;
  itemName: string;
  /** The source row + its aggregate member ids — never offered as targets. */
  excludeIds: string[];
  onClose: () => void;
}

/**
 * PM-253: pick a surviving product to merge this item into. Candidates come
 * from the PM-174 fuzzy duplicate-check; the search box re-queries it so the
 * user can reach any product, not just lookalikes. Unlike the add-flow's "did
 * you mean?" prompt, this asks for exact-normalized matches too
 * (`includeExact=1`) — a same-named row under a different canonical is a
 * prime merge target here. The merge itself is product-level and
 * irreversible — the confirm copy says so.
 */
export function MergeItemDialog({ itemId, itemName, excludeIds, onClose }: Props) {
  const router = useRouter();
  const toast = useToast();
  const [query, setQuery] = useState(itemName);
  const [targets, setTargets] = useState<MergeTarget[] | null>(null);
  const [picked, setPicked] = useState<MergeTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  // Guards against a double-submit from a fast double-click: the `busy` state
  // update isn't visible until the next render, so a synchronous ref is the
  // only thing that reliably blocks a second call already in flight.
  const submitting = useRef(false);

  useEffect(() => {
    const name = query.trim();
    if (name.length < 2) {
      // Deferred one microtask — the effect body itself must not schedule
      // state updates synchronously (react-hooks/set-state-in-effect).
      queueMicrotask(() => {
        setTargets([]);
        setSearchFailed(false);
      });
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      void (async () => {
        try {
          const res = await fetch(
            `/api/inventory/duplicate-check?name=${encodeURIComponent(name)}&includeExact=1`,
          );
          const body = (await res.json()) as { ok?: boolean; data?: { candidates?: ScoredItem[] } };
          if (cancelled) return;
          if (!res.ok || !body?.ok) throw new Error('search failed');
          const next = filterMergeTargets(body.data?.candidates ?? [], new Set(excludeIds));
          setTargets(next);
          setSearchFailed(false);
          // A newer search resolving can invalidate an earlier pick made from a
          // stale result list — drop it if it's no longer among the candidates.
          setPicked((p) => (p && next.some((t) => t.itemId === p.itemId) ? p : null));
        } catch {
          if (!cancelled) {
            setTargets([]);
            setSearchFailed(true);
          }
        }
      })();
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
    // excludeIds is a stable prop for the dialog's lifetime (the source row and
    // its aggregate members don't change while it's open) — re-running on its
    // array identity would refetch on every parent render for no reason.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const submit = async () => {
    if (!picked || busy || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const res = await fetch('/api/inventory/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ loserItemId: itemId, survivorItemId: picked.itemId }),
      });
      const body = (await res.json()) as {
        ok?: boolean;
        data?: { survivor_total_quantity?: number };
        error?: { message?: string };
      };
      if (!res.ok || !body?.ok) throw new Error(body?.error?.message ?? 'Could not merge.');
      const total = body.data?.survivor_total_quantity;
      toast.success(
        `Merged “${itemName}” into “${picked.displayName}”${total != null ? ` — now ${total} on hand` : ''}`,
      );
      router.refresh();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Something went wrong merging.');
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <div
      onClick={busy ? undefined : onClose}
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
        <h3 style={{ margin: '0 0 10px' }}>Merge {itemName} into…</h3>
        <p style={{ fontSize: 13, color: 'var(--pm-ink-2)', margin: '0 0 14px' }}>
          Everything about “{itemName}” — stock in every room, history, and prices — moves to the
          product you pick. This can’t be undone.
        </p>

        <input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPicked(null);
          }}
          placeholder="Search your inventory"
          aria-label="Search for the product to merge into"
          disabled={busy}
          style={{
            width: '100%',
            padding: '10px 12px',
            border: '1px solid var(--pm-line)',
            borderRadius: 8,
            fontSize: 14,
          }}
        />

        <div style={{ margin: '10px 0 0', maxHeight: 220, overflowY: 'auto' }} role="listbox">
          {targets === null ? (
            <p style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>Looking for matches…</p>
          ) : searchFailed ? (
            <p style={{ fontSize: 13, color: 'var(--pm-err)' }}>Search failed — try again.</p>
          ) : targets.length === 0 ? (
            <p style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
              No other products match — try a different search.
            </p>
          ) : (
            targets.map((t) => (
              <button
                key={t.itemId}
                type="button"
                role="option"
                aria-selected={picked?.itemId === t.itemId}
                className={
                  picked?.itemId === t.itemId ? 'inv-loc-menu-item is-current' : 'inv-loc-menu-item'
                }
                onClick={() => setPicked(t)}
                disabled={busy}
                style={{ display: 'block', width: '100%', textAlign: 'left' }}
              >
                {t.displayName}
                {t.roomName ? (
                  <span style={{ color: 'var(--pm-ink-3)' }}> — {t.roomName}</span>
                ) : null}
              </button>
            ))
          )}
        </div>

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 18 }}>
          <button type="button" className="pm-btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="pm-btn is-primary"
            onClick={() => void submit()}
            disabled={!picked || busy}
          >
            {busy ? 'Merging…' : picked ? `Merge into ${picked.displayName}` : 'Merge'}
          </button>
        </div>
      </div>
    </div>
  );
}
