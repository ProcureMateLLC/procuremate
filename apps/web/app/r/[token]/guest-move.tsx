'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  groupRoomsByBuilding,
  validateMoveLines,
  type DestinationRoom,
  type MoveCandidate,
} from '@/lib/locations/move-plan';

/**
 * Logged-out room-QR "move stock" flow (PM-274, batched in PM-333).
 *
 * The hub ships a whole order to one facility, so the destination is chosen ONCE
 * and stays on screen, then the mover checks off items and quantities and submits
 * the lot. The previous one-item-per-round-trip version made a 15-item order 15
 * trips — and re-picked the destination every time, which is how an order went to
 * the wrong facility.
 *
 * Loads via GET /api/room-qr/move (grant-cookie scoped); the source room and the
 * mover's name are taken server-side from the grant, never sent from here.
 */
export function GuestMove({
  room,
  submitterName,
  onDone,
  onBack,
}: {
  room: { id: string; name: string };
  submitterName: string;
  /** Reports the destination so the confirmation can name where it went. */
  onDone: (destination: string) => void;
  onBack: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<MoveCandidate[]>([]);
  const [rooms, setRooms] = useState<DestinationRoom[]>([]);
  const [toRoomId, setToRoomId] = useState('');
  // Checked rows and their quantities, keyed by item id. A row is in the order
  // only once checked; unchecking keeps the typed quantity for an easy re-check.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [qtys, setQtys] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Re-read the room's stock and destinations. Returns false if it couldn't. */
  const loadOptions = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch('/api/room-qr/move');
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { items?: MoveCandidate[]; rooms?: DestinationRoom[] };
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        setError(body?.error?.message ?? 'Could not load what can be moved. Rescan the code.');
        return false;
      }
      setItems(body.data?.items ?? []);
      setRooms(body.data?.rooms ?? []);
      return true;
    } catch (err) {
      console.error('room-qr: loading move options failed', err);
      setError('Something went wrong loading this room. Please try again.');
      return false;
    }
  }, []);

  useEffect(() => {
    // Deferred one microtask: the effect body itself must not schedule state
    // updates synchronously (react-hooks/set-state-in-effect), and the loader
    // sets loading/error state on its own schedule once it runs.
    queueMicrotask(() => void loadOptions().finally(() => setLoading(false)));
  }, [loadOptions]);

  const groups = useMemo(() => groupRoomsByBuilding(rooms), [rooms]);
  const destination = rooms.find((r) => r.roomId === toRoomId) ?? null;
  const destinationLabel = destination ? `${destination.building.name} · ${destination.name}` : '';

  const lines = [...picked].map((itemId) => ({ itemId, quantity: qtys[itemId] ?? 0 }));
  const check = validateMoveLines(lines, items);
  const errorFor = (itemId: string) => check.errors.find((e) => e.itemId === itemId)?.message;
  const ready = toRoomId !== '' && check.ok && !busy;

  function toggle(item: MoveCandidate) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(item.itemId)) next.delete(item.itemId);
      else next.add(item.itemId);
      return next;
    });
    // Default to 1 on first check, keeping any quantity typed earlier. Set outside
    // the updater above: updaters must stay pure (StrictMode double-invokes them).
    setQtys((q) => (q[item.itemId] ? q : { ...q, [item.itemId]: 1 }));
  }

  function setQty(itemId: string, raw: string) {
    const digits = raw.replace(/[^0-9]/g, '');
    setQtys((q) => ({ ...q, [itemId]: digits === '' ? 0 : Number(digits) }));
  }

  async function submit() {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/room-qr/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toRoomId,
          lines: check.lines.map((l) => ({ fromItemId: l.itemId, quantity: l.quantity })),
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { moved?: number };
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        throw new Error(body?.error?.message ?? 'Could not move that. Please try again.');
      }
      // The move is all-or-nothing on the server (PM-332): the whole order either
      // lands in one transaction or the request fails outright (handled above), so
      // an ok response means everything moved. Require `moved` to be a real number
      // so a shape drift or empty body can't score as a silent success.
      const moved = body.data?.moved;
      if (typeof moved !== 'number') {
        throw new Error(
          `Couldn't confirm what moved to ${destinationLabel}. Check the room before trying again.`,
        );
      }
      onDone(destinationLabel);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  const selectStyle: React.CSSProperties = {
    width: '100%',
    border: '1px solid var(--pm-line)',
    borderRadius: 10,
    padding: '10px 12px',
    // ≥16px so iOS Safari doesn't auto-zoom the page when the select gets
    // focus mid-flow — this is a phone-first guest surface.
    fontSize: 16,
    fontFamily: 'inherit',
    color: 'var(--pm-ink)',
    background: 'var(--pm-elev)',
  };

  return (
    <main className="pm-room-qr-shell">
      <div className="pm-home-card pm-room-qr-card">
        {/* Named back at the top, matching the other guest steps. */}
        <button type="button" className="pm-room-qr-back" onClick={onBack} disabled={busy}>
          <span aria-hidden>‹</span> {room.name}
        </button>
        <h1 className="ai-sheet-title">Move stock out of {room.name}</h1>
        <p className="ai-sheet-sub">
          Pick where it&apos;s going, then check off what&apos;s in it.
        </p>

        {loading ? (
          <p className="ai-sheet-sub" style={{ marginTop: 12 }}>
            Loading what&apos;s in this room…
          </p>
        ) : items.length === 0 ? (
          <p className="ai-sheet-sub" style={{ marginTop: 12 }}>
            There&apos;s nothing in {room.name} to move right now.
          </p>
        ) : rooms.length === 0 ? (
          <p className="ai-sheet-sub" style={{ marginTop: 12 }}>
            There&apos;s no other room to move it to yet.
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 8 }}>
            <label>
              <span className="ai-mate-label">Where is it going?</span>
              <select
                style={selectStyle}
                value={toRoomId}
                onChange={(e) => setToRoomId(e.target.value)}
              >
                <option value="">Choose a room…</option>
                {groups.map((g) => (
                  <optgroup key={g.buildingId ?? 'unassigned'} label={g.buildingName}>
                    {g.rooms.map((r) => (
                      <option key={r.roomId} value={r.roomId}>
                        {r.name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>

            <div>
              <span className="ai-mate-label">What&apos;s in the order?</span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }}>
                {items.map((item) => {
                  const on = picked.has(item.itemId);
                  const lineError = on ? errorFor(item.itemId) : undefined;
                  return (
                    <div
                      key={item.itemId}
                      style={{
                        border: `1px solid ${lineError ? 'var(--pm-err)' : 'var(--pm-line)'}`,
                        borderRadius: 10,
                        padding: '10px 12px',
                        background: on ? 'var(--pm-elev)' : 'transparent',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={() => toggle(item)}
                          aria-label={`Move ${item.displayName}`}
                          style={{ width: 20, height: 20, flexShrink: 0 }}
                        />
                        <span style={{ flex: 1, fontSize: 15 }}>
                          {item.displayName}
                          <span style={{ color: 'var(--pm-ink-3)', fontSize: 13 }}>
                            {' '}
                            ({item.quantityOnHand} on hand)
                          </span>
                        </span>
                        {on && (
                          <div className="ai-stepper" style={{ flexShrink: 0 }}>
                            <button
                              type="button"
                              className="ai-stepper-btn"
                              onClick={() =>
                                setQtys((q) => ({
                                  ...q,
                                  [item.itemId]: Math.max(1, (q[item.itemId] ?? 1) - 1),
                                }))
                              }
                              aria-label={`One fewer ${item.displayName}`}
                            >
                              −
                            </button>
                            <input
                              className="ai-stepper-input"
                              type="text"
                              inputMode="numeric"
                              value={qtys[item.itemId] ?? 1}
                              onChange={(e) => setQty(item.itemId, e.target.value)}
                              aria-label={`How many ${item.displayName}`}
                            />
                            <button
                              type="button"
                              className="ai-stepper-btn"
                              onClick={() =>
                                setQtys((q) => ({
                                  ...q,
                                  [item.itemId]: Math.min(
                                    item.quantityOnHand,
                                    (q[item.itemId] ?? 1) + 1,
                                  ),
                                }))
                              }
                              aria-label={`One more ${item.displayName}`}
                            >
                              +
                            </button>
                          </div>
                        )}
                      </div>
                      {lineError && (
                        <div className="ai-error" style={{ marginTop: 6 }}>
                          {lineError}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {error && <div className="ai-error">{error}</div>}

            {/* Footer is the action only — the way back is the named control at the
                top, matching the request, consume and add steps. */}
            <button
              type="button"
              className="pm-btn is-aqua"
              onClick={() => void submit()}
              disabled={!ready}
              style={{ marginTop: 4 }}
            >
              {busy
                ? 'Moving…'
                : picked.size === 0
                  ? 'Move it'
                  : `Move ${picked.size} item${picked.size === 1 ? '' : 's'}${
                      destination ? ` to ${destination.name}` : ''
                    }`}
            </button>
            <p className="ai-sheet-sub" style={{ fontSize: 12 }}>
              Moving as {submitterName} — this is recorded on each item&apos;s history.
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
