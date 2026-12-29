'use client';

import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { Tooltip } from '@/components/ui/tooltip';

interface PatchResponse {
  ok: boolean;
  error?: { message: string };
}

// Quiet window after the last tap/keystroke before the new threshold is saved.
// Rapid stepper taps coalesce into a single PATCH of the final value.
const FLUSH_DELAY_MS = 600;

/**
 * Inline low-stock threshold stepper for the item detail page (PM-293).
 *
 * Same optimistic/debounced interaction as QuickAdjustButtons, but it writes an
 * ABSOLUTE value (reorder_point) via the existing PATCH /api/inventory/[id] →
 * update_inventory_metadata path — the same authorized mutation the full edit
 * sheet uses, so RLS/capability checks and restock recommendations behave
 * identically. 0 means "no target level here" (matching the engine's semantics).
 */
export function ReorderPointStepper({ itemId, value }: { itemId: string; value: number }) {
  const router = useRouter();
  const toast = useToast();
  const [, startTransition] = useTransition();

  // Optimistic display while a save is pending; null = show the server value.
  const [optimistic, setOptimistic] = useState<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The value a debounce timer is waiting to send, or null when nothing is
  // queued. Lets the unmount cleanup deliver a just-made edit (see below).
  const pendingRef = useRef<number | null>(null);
  // The latest committed server value, for rollback on a failed save.
  const valueRef = useRef(value);
  // Server refresh wins once it lands — adjusted during render (the documented pattern) instead of a setState-only effect (react-hooks/set-state-in-effect); the rollback ref still syncs in an effect, where ref writes belong.
  const [prevValue, setPrevValue] = useState(value);
  if (prevValue !== value) {
    setPrevValue(value);
    setOptimistic(null);
  }
  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  const display = optimistic ?? value;

  const flush = useCallback(
    (next: number) => {
      // The queued value is being sent now, so the unmount cleanup must not
      // re-send it.
      pendingRef.current = null;
      void (async () => {
        const res = await fetch(`/api/inventory/${itemId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reorder_point: next }),
        });
        const body = (await res.json().catch(() => null)) as PatchResponse | null;
        if (!res.ok || !body?.ok) {
          setOptimistic(valueRef.current === next ? null : valueRef.current);
          toast.error(body?.error?.message ?? 'Could not save the new target level');
          return;
        }
        startTransition(() => router.refresh());
      })();
    },
    [itemId, router, toast, startTransition],
  );

  const setThreshold = (next: number) => {
    const clamped = Math.max(0, Math.trunc(next));
    setOptimistic(clamped);
    pendingRef.current = clamped;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => flush(clamped), FLUSH_DELAY_MS);
  };

  // Flush a still-pending debounced edit if the component unmounts within the
  // debounce window (the user navigates away or the row re-renders out) so a
  // just-made threshold change is never silently lost — the optimistic UI
  // already showed it as saved. keepalive lets the PATCH survive the
  // navigation. Mirrors QuickAdjustButtons' unmount flush.
  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      const next = pendingRef.current;
      pendingRef.current = null;
      if (next == null || next === valueRef.current) return;
      void fetch(`/api/inventory/${itemId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reorder_point: next }),
        keepalive: true,
      });
    };
  }, [itemId]);

  return (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <Tooltip label="Lower the target level">
        <button
          type="button"
          className="qa-btn is-lg"
          aria-label="Lower the target level"
          disabled={display <= 0}
          onClick={() => setThreshold(display - 1)}
        >
          <Glyph d="M5 12h14" />
        </button>
      </Tooltip>
      <input
        type="text"
        inputMode="numeric"
        aria-label="Target level"
        value={display}
        onChange={(e) => {
          const v = e.target.value.replace(/[^0-9]/g, '');
          setThreshold(v === '' ? 0 : Number(v));
        }}
        style={{
          width: 52,
          height: 34,
          textAlign: 'center',
          fontWeight: 700,
          fontSize: 14,
          color: 'var(--pm-ink)',
          background: 'var(--pm-bg-soft, #fff)',
          border: '1px solid var(--pm-line)',
          borderRadius: 8,
        }}
      />
      <Tooltip label="Raise the target level">
        <button
          type="button"
          className="qa-btn is-lg"
          aria-label="Raise the target level"
          onClick={() => setThreshold(display + 1)}
        >
          <Glyph d="M12 5v14M5 12h14" />
        </button>
      </Tooltip>
    </div>
  );
}

function Glyph({ d }: { d: string }) {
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
      <path d={d} />
    </svg>
  );
}
