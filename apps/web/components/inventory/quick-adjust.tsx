'use client';

import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { Tooltip } from '@/components/ui/tooltip';
import { pluralizeUnit } from '@/lib/inventory/units';

interface AdjustResponse {
  ok: boolean;
  error?: { message: string };
}

// How long to wait after the last click before flushing the accumulated delta
// to the server. Rapid clicks coalesce into a single request inside this window.
const FLUSH_DELAY_MS = 500;

/**
 * Inline -/+ buttons next to an inventory row's qty.
 *
 * Rapid clicks accumulate locally for instant optimistic feedback and are
 * flushed as ONE batched POST to /api/inventory/[id]/adjust (net delta,
 * `source: 'manual'`) after a short quiet window — so spamming +/+/+ never
 * drops clicks or fires a request per click. After a flush succeeds the route
 * refreshes and the canonical count reconciles the optimistic value.
 *
 * Buttons swallow click + prevent default so the parent `<Link>` (the row
 * itself) doesn't navigate into the detail page.
 */
export function QuickAdjustButtons({
  itemId,
  quantity,
  unit,
}: {
  itemId: string;
  quantity: number;
  unit: string;
}) {
  const router = useRouter();
  const toast = useToast();
  const [, startTransition] = useTransition();

  // Optimistic display = server quantity + clicks not yet committed.
  const [optimistic, setOptimistic] = useState<number | null>(null);
  // Net delta accumulated since the last flush (kept in a ref so the debounced
  // flush always reads the latest value without re-binding the timer).
  const pendingRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Mirror the latest server quantity so an error rollback inside a long-lived
  // flush closure reconciles against the current count, not a stale one.
  const quantityRef = useRef(quantity);
  useEffect(() => {
    quantityRef.current = quantity;
  }, [quantity]);

  const display = Math.max(0, optimistic ?? quantity);
  const unitLabel = pluralizeUnit(unit, display);

  // When the server-refreshed quantity lands, reconcile: if clicks are still
  // outstanding keep showing server + pending, otherwise drop the optimistic
  // value so the canonical count wins (it may differ if a camera event or
  // another user changed stock concurrently).
  useEffect(() => {
    setOptimistic(pendingRef.current !== 0 ? quantity + pendingRef.current : null);
  }, [quantity]);

  const flush = useCallback(() => {
    const delta = pendingRef.current;
    pendingRef.current = 0;
    if (delta === 0) return;
    void (async () => {
      const res = await fetch(`/api/inventory/${itemId}/adjust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delta, source: 'manual' }),
      });
      const body = (await res.json().catch(() => null)) as AdjustResponse | null;
      if (!res.ok || !body?.ok) {
        // Roll back the failed batch's optimistic contribution and report it,
        // reconciling against the latest server quantity (not a stale closure).
        setOptimistic((o) => {
          const base = quantityRef.current;
          const next = (o ?? base) - delta;
          return next === base ? null : next;
        });
        toast.error(body?.error?.message ?? 'Could not adjust');
        return;
      }
      // Pull fresh server state; the effect above reconciles the optimistic
      // value once the canonical quantity prop updates.
      startTransition(() => router.refresh());
    })();
  }, [itemId, router, toast, startTransition]);

  // Flush any pending clicks if the component unmounts (e.g. the user navigates
  // into the row) so a just-clicked adjustment is never silently lost.
  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      const delta = pendingRef.current;
      pendingRef.current = 0;
      if (delta === 0) return;
      void fetch(`/api/inventory/${itemId}/adjust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delta, source: 'manual' }),
        keepalive: true,
      });
    };
  }, [itemId]);

  const adjust = (delta: 1 | -1, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Clamp at zero: ignore a decrement that would drive the display negative.
    if (delta === -1 && display <= 0) return;
    pendingRef.current += delta;
    setOptimistic(Math.max(0, quantity + pendingRef.current));
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(flush, FLUSH_DELAY_MS);
  };

  // Typing an exact count: commit the difference from the current display as a
  // net delta, then flush immediately (no point debouncing a deliberate value).
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const startEditing = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDraft(String(display));
    setEditing(true);
  };

  const commitTyped = () => {
    setEditing(false);
    const v = parseInt(draft, 10);
    if (Number.isNaN(v) || v < 0 || v === display) return;
    pendingRef.current += v - display;
    setOptimistic(Math.max(0, quantity + pendingRef.current));
    if (timerRef.current) clearTimeout(timerRef.current);
    flush();
  };

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        // Don't let the row's underline / hover bleed onto the buttons.
        textDecoration: 'none',
      }}
    >
      {editing ? (
        <input
          className="qa-num-input"
          inputMode="numeric"
          autoFocus
          value={draft}
          aria-label="Set count"
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitTyped();
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setEditing(false);
            }
          }}
          onBlur={commitTyped}
        />
      ) : (
        <button
          type="button"
          className="qa-num"
          aria-label={`Edit count, currently ${display}`}
          onClick={startEditing}
        >
          {display}{' '}
          <span style={{ fontWeight: 500, color: 'var(--pm-ink-3)', fontSize: 12 }}>
            {unitLabel}
          </span>
        </button>
      )}
      <div style={{ display: 'inline-flex', gap: 4 }}>
        <Tooltip label={`Decrease ${pluralizeUnit(unit, 2)} by 1`}>
          <button
            type="button"
            aria-label={`Decrease ${pluralizeUnit(unit, 2)} by 1`}
            disabled={display <= 0}
            onClick={(e) => adjust(-1, e)}
            className="qa-btn"
          >
            <MinusGlyph />
          </button>
        </Tooltip>
        <Tooltip label={`Increase ${pluralizeUnit(unit, 2)} by 1`}>
          <button
            type="button"
            aria-label={`Increase ${pluralizeUnit(unit, 2)} by 1`}
            onClick={(e) => adjust(1, e)}
            className="qa-btn"
          >
            <PlusGlyph />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

function MinusGlyph() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
    >
      <path d="M5 12h14" />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}
