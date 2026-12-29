'use client';

import { useEffect, useMemo, useRef, useState } from 'react';

interface StockItem {
  itemId: string;
  displayName: string;
  quantityOnHand: number;
  unit: string | null;
  usual: boolean;
}

/** How long the "Used N · Undo" snackbar stays cancellable before it commits. */
const UNDO_MS = 4000;

/**
 * Logged-out room-QR "took stock out" flow (PM-341) — the everyday consume action.
 * Loads the room's stock (GET /api/room-qr/consume), then each −1 tap optimistically
 * draws the row down and starts a short Undo window; when it lapses (or another item
 * is touched, or Done is pressed) the accumulated quantity POSTs once. Batching rapid
 * taps into a single write keeps it as fast as a barcode reader with a real undo. The
 * room + submitter come from the signed grant server-side, never from here.
 */
export function GuestConsume({
  room,
  submitterName,
  onDone,
  onBack,
}: {
  room: { id: string; name: string };
  submitterName: string;
  onDone: () => void;
  onBack: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<StockItem[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  // The single in-flight Undo window. Rapid taps on the same item accumulate here.
  const [pending, setPending] = useState<{ itemId: string; name: string; qty: number } | null>(
    null,
  );
  const [usedTotal, setUsedTotal] = useState(0);
  // How many of each item the scanner has counted out this session — shown on the
  // row as a tally that climbs, so it reads as "counting what I used" (addition),
  // not "42 minus 1" mental math. Display-only; the commit machinery is `pending`.
  const [takenByItem, setTakenByItem] = useState<Record<string, number>>({});
  // True while the final commit is in flight after Done, so we can hold the screen.
  const [finishing, setFinishing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Latest pending snapshot for handlers that must flush without waiting on a render.
  const pendingRef = useRef<typeof pending>(null);
  // Latest per-item tally, so setRowTaken can read the current count synchronously
  // when a rapid burst of taps/keystrokes fires between renders.
  const takenByItemRef = useRef<Record<string, number>>({});
  // Synced after commit, not during render (react-hooks/refs): the handlers
  // that read these fire from DOM events, which always land after the effects
  // of the render that changed the values.
  useEffect(() => {
    pendingRef.current = pending;
    takenByItemRef.current = takenByItem;
  }, [pending, takenByItem]);
  // Every commit still awaiting the server. `finish` must wait on ALL of them — not
  // just the trailing one — or a fire-and-forget commit from an earlier item switch
  // could fail after we've already shown "All set" over a write that never landed.
  const inFlight = useRef<Set<Promise<boolean>>>(new Set());

  // Start a commit, register it as in-flight, and unregister it once it settles.
  function dispatch(p: { itemId: string; name: string; qty: number }): Promise<boolean> {
    const promise = commit(p);
    inFlight.current.add(promise);
    void promise.finally(() => inFlight.current.delete(promise));
    return promise;
  }

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        // Bounded: an unbounded GET leaves "Loading what's in this room…" on
        // screen forever on dead warehouse wifi, with nothing to act on.
        const res = await fetch('/api/room-qr/consume', { signal: AbortSignal.timeout(15000) });
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          data?: { items?: StockItem[] };
          error?: { message?: string };
        } | null;
        if (!active) return;
        if (!res.ok || !body?.ok) {
          setError(body?.error?.message ?? 'Could not load this room. Rescan the code.');
          return;
        }
        setItems(body.data?.items ?? []);
      } catch {
        if (active) setError('Something went wrong loading this room. Please try again.');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Commit the accumulated quantity for one item. Optimistic UI already drew it down,
  // so a failure re-adds it to the row and surfaces the message. Returns whether the
  // write landed, so `finish` can wait for the last one before leaving the screen.
  async function commit(p: { itemId: string; name: string; qty: number }): Promise<boolean> {
    try {
      const res = await fetch('/api/room-qr/consume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: p.itemId, quantity: p.qty }),
        // A commit that never settles would hold `finish` open forever, leaving
        // the guest on a screen that never says "All set".
        signal: AbortSignal.timeout(15000),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { deducted?: number; capped?: boolean };
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        throw new Error(body?.error?.message ?? 'Could not record that. Please try again.');
      }
      // Count what the server actually took, not what we asked for — a concurrent
      // take can leave fewer on the shelf, and the server clamps to that.
      const deducted = body.data?.deducted ?? p.qty;
      setUsedTotal((t) => t + deducted);
      if (deducted < p.qty) {
        // Clamped: the shelf ran short of this commit. Reconcile the optimistic row to
        // the truth (0 left) and pull the shortfall back out of the row's tally — with a
        // typable field the guest can ask for more than exists, and the field must not
        // keep claiming a count the server never recorded.
        setItems((prev) =>
          prev.map((it) => (it.itemId === p.itemId ? { ...it, quantityOnHand: 0 } : it)),
        );
        setTakenByItem((m) => ({
          ...m,
          [p.itemId]: Math.max(0, (m[p.itemId] ?? 0) - (p.qty - deducted)),
        }));
        setError(
          `Only ${deducted} ${p.name} ${deducted === 1 ? 'was' : 'were'} left — recorded ${deducted}.`,
        );
      }
      return true;
    } catch (err) {
      // Roll the optimistic UI all the way back: restore the shelf count AND the
      // per-row "counted" tally (usedTotal was never bumped — that's success-only),
      // so a failed write can't leave the row showing a count it didn't record.
      setItems((prev) =>
        prev.map((it) =>
          it.itemId === p.itemId ? { ...it, quantityOnHand: it.quantityOnHand + p.qty } : it,
        ),
      );
      setTakenByItem((m) => ({ ...m, [p.itemId]: Math.max(0, (m[p.itemId] ?? 0) - p.qty) }));
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
      return false;
    }
  }

  function clearTimer() {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }

  // Fire the pending commit now (no await) and reset the window. Used when switching
  // items mid-window, where the component stays mounted to show any error.
  function flushPending() {
    clearTimer();
    const p = pendingRef.current;
    if (p) {
      void dispatch(p);
      pendingRef.current = null;
      setPending(null);
    }
  }

  // Set how many of an item have been taken this session to an absolute number,
  // recording the change instantly: optimistic draw-down + a short Undo window +
  // one batched write, the same machinery a single tap always used. It is the one
  // path behind every control — + and − step it by one, typing sets it outright —
  // so "tap to count" and "type the amount" are the same action and both record as
  // you go. You can never go BELOW what has already committed: the consume write
  // only deducts, so a committed take can't be un-taken here — the Undo snackbar
  // reverses it inside the window instead.
  function setRowTaken(item: StockItem, target: number) {
    setError(null);
    // One in-flight window at a time: committing a different item first is exactly
    // what tapping between items did.
    const prev = pendingRef.current;
    if (prev && prev.itemId !== item.itemId) flushPending();
    const open = pendingRef.current; // null, or this item's still-open window
    const takenNow = takenByItemRef.current[item.itemId] ?? 0;
    const committed = takenNow - (open?.itemId === item.itemId ? open.qty : 0);
    const next = Math.max(committed, Math.max(0, Math.floor(target || 0)));
    const delta = next - takenNow;
    if (delta === 0) return;

    setTakenByItem((m) => ({ ...m, [item.itemId]: next }));
    setItems((list) =>
      list.map((it) =>
        it.itemId === item.itemId
          ? { ...it, quantityOnHand: Math.max(0, it.quantityOnHand - delta) }
          : it,
      ),
    );

    const pendingQty = next - committed;
    clearTimer();
    if (pendingQty <= 0) {
      pendingRef.current = null;
      setPending(null);
      return;
    }
    const window = { itemId: item.itemId, name: item.displayName, qty: pendingQty };
    pendingRef.current = window;
    setPending(window);
    timer.current = setTimeout(() => {
      const p = pendingRef.current;
      if (p) {
        void dispatch(p);
        pendingRef.current = null;
        setPending(null);
      }
    }, UNDO_MS);
  }

  function undo() {
    clearTimer();
    const p = pendingRef.current;
    if (!p) return;
    setTakenByItem((m) => ({ ...m, [p.itemId]: Math.max(0, (m[p.itemId] ?? 0) - p.qty) }));
    setItems((list) =>
      list.map((it) =>
        it.itemId === p.itemId ? { ...it, quantityOnHand: it.quantityOnHand + p.qty } : it,
      ),
    );
    setPending(null);
  }

  // Leaving this step must wait for EVERY outstanding write, not just the last one.
  // Done unmounts us, and Back can leave the consume step; either way, any pending
  // "1" tap must be sent before the user is told they are somewhere else.
  async function savePendingWork(): Promise<boolean> {
    clearTimer();
    const p = pendingRef.current;
    if (p) {
      pendingRef.current = null;
      setPending(null);
      void dispatch(p);
    }
    const outstanding = [...inFlight.current];
    if (outstanding.length > 0) {
      setFinishing(true);
      const results = await Promise.all(outstanding);
      setFinishing(false);
      // Any failed commit already re-added its row and set the error; stay put so the
      // guest sees it rather than a false success.
      if (results.some((landed) => !landed)) return false;
    }
    return true;
  }

  async function finish() {
    if (!(await savePendingWork())) return;
    onDone();
  }

  async function back() {
    if (!(await savePendingWork())) return;
    onBack();
  }

  useEffect(() => () => clearTimer(), []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((i) => i.displayName.toLowerCase().includes(q));
  }, [items, query]);

  const inputStyle: React.CSSProperties = {
    width: '100%',
    border: '1px solid var(--pm-line)',
    borderRadius: 10,
    padding: '10px 12px',
    // ≥16px so iOS Safari doesn't auto-zoom on focus (phone-first guest surface).
    fontSize: 16,
    fontFamily: 'inherit',
    color: 'var(--pm-ink)',
    background: 'var(--pm-elev)',
  };

  return (
    <main className="pm-room-qr-shell">
      <div className="pm-home-card pm-room-qr-card">
        <h1 className="ai-sheet-title">What did you take from {room.name}?</h1>
        <p className="ai-sheet-sub">Tap once for each one you use — we&apos;ll keep the count.</p>

        {loading ? (
          <p className="ai-sheet-sub" style={{ marginTop: 12 }}>
            Loading what&apos;s in this room…
          </p>
        ) : /* A load that FAILED must not read as a room that is empty. Both end
              up with items === [], but "there's nothing here" is a calm, normal
              answer — the guest believes the shelf is bare, leaves, and records
              nothing, while the real problem (a 500, a dropped connection) is
              invisible on both ends. Check the error first, same order as the
              ask screen. */
        error && items.length === 0 ? (
          <>
            <div className="ai-error" role="alert">
              {error}
            </div>
            <button type="button" className="pm-btn" onClick={onBack} style={{ marginTop: 12 }}>
              Back
            </button>
          </>
        ) : items.length === 0 ? (
          <>
            <p className="ai-sheet-sub" style={{ marginTop: 12 }}>
              There&apos;s nothing in {room.name} to take yet.
            </p>
            <button type="button" className="pm-btn" onClick={onBack} style={{ marginTop: 12 }}>
              Back
            </button>
          </>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 8 }}>
            <input
              style={inputStyle}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search this room…"
              aria-label="Search items"
              autoFocus
            />

            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                maxHeight: '52vh',
                overflowY: 'auto',
              }}
            >
              {filtered.length === 0 ? (
                <p className="ai-sheet-sub" style={{ margin: '4px 0' }}>
                  No items match &ldquo;{query.trim()}&rdquo;.
                </p>
              ) : (
                filtered.map((item) => {
                  const taken = takenByItem[item.itemId] ?? 0;
                  // How far − can still walk back: only the part not yet committed.
                  // Once the Undo window lapses the take is locked in (deduct-only
                  // API), so − stops there rather than pretending to un-take it.
                  const committedFloor =
                    pending?.itemId === item.itemId ? taken - pending.qty : taken;
                  return (
                    <div
                      key={item.itemId}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        border: '1px solid var(--pm-line)',
                        borderRadius: 12,
                        padding: '10px 12px',
                        background: 'var(--pm-elev)',
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0, textAlign: 'left' }}>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            fontWeight: 600,
                            color: 'var(--pm-ink)',
                            minWidth: 0,
                          }}
                        >
                          <span
                            style={{
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {item.displayName}
                          </span>
                          {item.usual && (
                            <span
                              style={{
                                flex: '0 0 auto',
                                fontSize: 11,
                                fontWeight: 700,
                                letterSpacing: 0.3,
                                textTransform: 'uppercase',
                                color: 'var(--pm-aqua-deep)',
                                background: 'var(--pm-aqua-soft)',
                                borderRadius: 6,
                                padding: '1px 6px',
                              }}
                            >
                              Usual
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
                          {item.quantityOnHand} {item.unit ?? 'on hand'}
                        </div>
                      </div>
                      {/* One control per row: − steps back within the Undo window,
                          the middle is the count taken (typable — set 12 at once
                          instead of tapping twelve times), + takes one more. Every
                          change records instantly, so tapping and typing are the
                          same act. A row rests at 0 (nothing taken); the first tap
                          or keystroke makes it 1. */}
                      <div className="ai-stepper" style={{ flex: '0 0 auto' }}>
                        <button
                          type="button"
                          className="ai-stepper-btn"
                          onClick={() => setRowTaken(item, taken - 1)}
                          aria-label={`Take one fewer ${item.displayName}`}
                          disabled={taken <= committedFloor}
                        >
                          −
                        </button>
                        <input
                          className="ai-stepper-input"
                          type="text"
                          inputMode="numeric"
                          aria-label={`How many ${item.displayName} taken`}
                          value={taken === 0 ? '' : String(taken)}
                          placeholder="0"
                          disabled={item.quantityOnHand <= 0 && taken === 0}
                          onChange={(e) => {
                            const v = e.target.value.replace(/[^0-9]/g, '');
                            setRowTaken(item, v === '' ? 0 : Number(v));
                          }}
                        />
                        <button
                          type="button"
                          className="ai-stepper-btn"
                          onClick={() => setRowTaken(item, taken + 1)}
                          aria-label={`Take one more ${item.displayName}`}
                          disabled={item.quantityOnHand <= 0}
                        >
                          +
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {error && <div className="ai-error">{error}</div>}

            <div className="pm-room-qr-footer">
              <button
                type="button"
                className="pm-btn"
                onClick={() => void back()}
                disabled={finishing}
              >
                Back
              </button>
              <button
                type="button"
                className="pm-btn is-aqua"
                onClick={() => void finish()}
                disabled={finishing}
              >
                {finishing ? 'Saving…' : `Done${usedTotal > 0 ? ` (${usedTotal} used)` : ''}`}
              </button>
            </div>
            <p className="ai-sheet-sub" style={{ fontSize: 12 }}>
              Recording as {submitterName} — this shows on each item&apos;s history.
            </p>
          </div>
        )}
      </div>

      {pending && (
        <div
          role="status"
          style={{
            position: 'fixed',
            left: '50%',
            bottom: 20,
            transform: 'translateX(-50%)',
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            maxWidth: 'calc(100vw - 32px)',
            padding: '10px 14px',
            borderRadius: 12,
            background: 'var(--pm-ink)',
            color: 'var(--pm-bg)',
            boxShadow: 'var(--pm-lift-overlay)',
          }}
        >
          <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            Used {pending.qty} {pending.name}
          </span>
          <button
            type="button"
            onClick={undo}
            style={{
              flex: '0 0 auto',
              background: 'transparent',
              border: 'none',
              color: 'var(--pm-aqua-soft)',
              fontWeight: 700,
              fontSize: 15,
              cursor: 'pointer',
            }}
          >
            Undo
          </button>
        </div>
      )}
    </main>
  );
}
