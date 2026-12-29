'use client';

import { useEffect, useState } from 'react';

interface Arrival {
  requestId: string;
  displayName: string;
  /** How many were sent — the confirm starts here; a short delivery edits it down. */
  quantity: number;
}

/**
 * Logged-out "confirm arrival" flow (PM-347). The asker has no account and their
 * original grant died two hours after they asked, so there is no session to reach them
 * through — they confirm by rescanning THIS room's code, which mints a fresh grant, and
 * that grant is enough to confirm this room's in-transit requests.
 *
 * This is the ONLY point counts move. Confirming a line runs the existing transfer path
 * (receive_request → room_qr_move_item), moving exactly what actually landed: a partial
 * delivery records the real number and leaves the shortfall visible; zero closes the
 * request and moves nothing. The room and submitter come from the grant server-side, so
 * a grant for one room can never confirm another room's request.
 */
export function GuestReceive({
  room,
  onDone,
  onBack,
}: {
  room: { id: string; name: string };
  onDone: () => void;
  onBack: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [arrivals, setArrivals] = useState<Arrival[]>([]);
  // Received quantity per line, defaulting to what was sent — most deliveries are whole.
  const [received, setReceived] = useState<Map<string, number>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch('/api/room-qr/receive', { signal: AbortSignal.timeout(15000) });
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          data?: { arrivals?: Arrival[] };
          error?: { message?: string };
        } | null;
        if (!active) return;
        if (!res.ok || !body?.ok) {
          setError(body?.error?.message ?? 'Could not load what’s on its way. Rescan the code.');
          return;
        }
        const list = body.data?.arrivals ?? [];
        setArrivals(list);
        setReceived(new Map(list.map((a) => [a.requestId, a.quantity])));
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

  function setQty(requestId: string, next: number, max: number) {
    // Clamp to [0, sent]: zero is legal (never came), over-sent is not (the RPC clamps
    // anyway, but keep the UI honest about what it will record).
    const clamped = Math.max(0, Math.min(max, Math.floor(next) || 0));
    setReceived((prev) => new Map(prev).set(requestId, clamped));
  }

  async function confirm(arrival: Arrival) {
    if (busy) return;
    setBusy(arrival.requestId);
    setError(null);
    try {
      const qty = received.get(arrival.requestId) ?? arrival.quantity;
      const res = await fetch('/api/room-qr/receive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: arrival.requestId, receivedQuantity: qty }),
        signal: AbortSignal.timeout(15000),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        throw new Error(body?.error?.message ?? 'Could not confirm that. Please try again.');
      }
      // Drop the confirmed line; when the last one clears, the whole job is done.
      const remaining = arrivals.filter((a) => a.requestId !== arrival.requestId);
      setArrivals(remaining);
      if (remaining.length === 0) onDone();
    } catch (err) {
      const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
      setError(
        timedOut
          ? 'That took too long to confirm. Check your signal and try again.'
          : err instanceof Error
            ? err.message
            : 'Could not confirm that. Please try again.',
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <main className="pm-room-qr-shell">
      <div className="pm-home-card pm-room-qr-card">
        <button type="button" className="pm-room-qr-back" onClick={onBack} disabled={busy !== null}>
          <span aria-hidden>‹</span> {room.name}
        </button>
        <h1 className="ai-sheet-title">Did it arrive in {room.name}?</h1>
        <p className="ai-sheet-sub">
          Confirm what landed. If some is missing, change the number — we only move what actually
          turned up.
        </p>

        {loading ? (
          <p className="ai-sheet-sub" style={{ marginTop: 12 }}>
            Loading what&apos;s on its way…
          </p>
        ) : arrivals.length === 0 ? (
          <p className="ai-sheet-sub" style={{ marginTop: 12 }}>
            Nothing is on its way to {room.name} right now.
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 8 }}>
            {arrivals.map((a) => {
              const qty = received.get(a.requestId) ?? a.quantity;
              const working = busy === a.requestId;
              const short = qty < a.quantity;
              return (
                <div key={a.requestId} className="req-row">
                  <div className="req-main">
                    <div className="req-item">
                      {a.displayName}
                      <span className="req-qty"> — sent {a.quantity}</span>
                    </div>
                    <div className="req-meta" style={{ alignItems: 'center', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <button
                          type="button"
                          className="pm-btn is-ghost"
                          aria-label="One fewer"
                          disabled={busy !== null || qty <= 0}
                          onClick={() => setQty(a.requestId, qty - 1, a.quantity)}
                        >
                          −
                        </button>
                        <input
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={a.quantity}
                          value={qty}
                          onChange={(e) => setQty(a.requestId, e.target.valueAsNumber, a.quantity)}
                          aria-label={`How many ${a.displayName} arrived`}
                          style={{
                            width: 64,
                            textAlign: 'center',
                            border: '1px solid var(--pm-line)',
                            borderRadius: 8,
                            padding: '8px 6px',
                            fontSize: 16,
                            fontFamily: 'inherit',
                            color: 'var(--pm-ink)',
                            background: 'var(--pm-elev)',
                          }}
                        />
                        <button
                          type="button"
                          className="pm-btn is-ghost"
                          aria-label="One more"
                          disabled={busy !== null || qty >= a.quantity}
                          onClick={() => setQty(a.requestId, qty + 1, a.quantity)}
                        >
                          +
                        </button>
                      </div>
                      {short && (
                        <span className="pm-pill is-warn">
                          {qty === 0 ? 'None arrived' : `${a.quantity - qty} short`}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="req-actions">
                    <button
                      type="button"
                      className="pm-btn is-aqua"
                      disabled={busy !== null}
                      onClick={() => void confirm(a)}
                    >
                      {working ? 'Confirming…' : 'Confirm'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {error && (
          <div className="ai-error" role="alert" style={{ marginTop: 12 }}>
            {error}
          </div>
        )}
      </div>
    </main>
  );
}
