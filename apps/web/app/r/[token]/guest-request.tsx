'use client';

import { useEffect, useMemo, useState } from 'react';
// Type-only import (erased at compile) so the client can share the server loader's
// recipient shape without a parallel declaration — never pulls the service client in.
import type { GuestRecipients } from '@/lib/room-qr/load';

interface RequestableItem {
  /** canonical_item_id — the key the hub matches its stock on to fulfil the ask. */
  productKey: string;
  productName: string;
  /** What this room usually gets, from its own history (suggestMoveQuantity, computed
   * server-side). Absent when there's nothing recent to go on — then we don't guess. */
  suggested?: { quantity: number; basis: 'usual' | 'last' };
}

/** One product in the request basket. `productKey` is a canonical_item_id for a
 *  catalog item, or null for a freeform / non-catalog ask (PM-366). */
interface BasketLine {
  productKey: string | null;
  productName: string;
  quantity: number;
}

/** A basket line's stable key: the canonical id for a catalog item, or a
 *  name-derived key for a freeform ask so the same typed name can't double up. */
function freeformKey(name: string): string {
  return `freeform:${name.trim().toLowerCase()}`;
}

/** The picker's value: '' (unaddressed), 'u:<userId>', or 'b:<buildingId>'. Prefixed so
 *  a person and a building can never be mistaken for each other. */
function recipientValueFor(kind: 'user' | 'building', id: string): string {
  return `${kind === 'user' ? 'u' : 'b'}:${id}`;
}

/**
 * Logged-out room-QR "request stock" flow (PM-340 / PM-341 / PM-365 / PM-366). Loads
 * what this room normally stocks (GET /api/room-qr/request, grant-cookie scoped) and
 * POSTs a basket of products + quantities. The requesting room and the requester's
 * name are taken server-side from the grant, never sent from here — same seam as
 * GuestMove.
 *
 * A basket, not one thing (PM-365): a run to the hub is usually several products —
 * out of gloves AND wipes AND briefs — so tapping "+" on each drops it in the draft
 * and they all go out in one ask, instead of the last tap replacing the one before it.
 *
 * No dead ends (PM-366): if the room needs something the org doesn't track yet, the
 * search offers "Ask for '<what you typed>'" — a freeform line the hub sees as a new
 * item and decides on, rather than making the guest set up inventory first.
 *
 * This replaces a WhatsApp message, so it has to cost less than typing one. The
 * screen is deliberately the same shape as GuestConsume — searchable rows, not a
 * chip wall. What this room *usually* asks for leads; everything else is one search
 * away. A room with no history falls back to the full list rather than an empty
 * section.
 */
export function GuestRequest({
  room,
  submitterName,
  onDone,
  onBack,
  onAddStock,
}: {
  room: { id: string; name: string };
  submitterName: string;
  onDone: () => void;
  onBack: () => void;
  /** Jump straight to "Add new stock" — the neighbouring flow a scanner at the
   *  shelf most often wants instead, without walking back through the menu. */
  onAddStock: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<RequestableItem[]>([]);
  const [query, setQuery] = useState('');
  // The basket: line key → line. A Map keeps insertion order, so the draft reads
  // back in the order things were added.
  const [basket, setBasket] = useState<Map<string, BasketLine>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Who the ask is addressed to (PM-363). recipientValue is '', 'u:<id>' or 'b:<id>'.
  const [recipients, setRecipients] = useState<GuestRecipients | null>(null);
  const [recipientValue, setRecipientValue] = useState('');

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        // Bounded for the same reason as the POST below — an unbounded GET leaves
        // "Loading what you can ask for…" on screen forever with no explanation.
        const res = await fetch('/api/room-qr/request', { signal: AbortSignal.timeout(15000) });
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          data?: { items?: RequestableItem[]; recipients?: GuestRecipients };
          error?: { message?: string };
        } | null;
        if (!active) return;
        if (!res.ok || !body?.ok) {
          setError(body?.error?.message ?? 'Could not load this room. Rescan the code.');
          return;
        }
        setItems(body.data?.items ?? []);
        const r = body.data?.recipients ?? null;
        setRecipients(r);
        if (r) {
          const total = r.people.length + r.buildings.length;
          // One possible recipient is not a choice, it's a tax: address it silently and
          // let the UI say so in a line. Otherwise pre-fill the sensible default.
          if (total === 1) {
            const sole = r.people[0]
              ? recipientValueFor('user', r.people[0].id)
              : recipientValueFor('building', r.buildings[0]!.id);
            setRecipientValue(sole);
          } else if (r.default) {
            setRecipientValue(recipientValueFor(r.default.kind, r.default.id));
          }
        }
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

  // Only a real habit leads the screen. A single past sighting ('last') isn't
  // enough to promote an item above everything else.
  const usuals = useMemo(() => items.filter((i) => i.suggested?.basis === 'usual'), [items]);

  const q = query.trim();
  const searching = q !== '';
  const matches = useMemo(() => {
    if (!searching) return items;
    const lower = q.toLowerCase();
    return items.filter((i) => i.productName.toLowerCase().includes(lower));
  }, [items, q, searching]);

  // Searching shows everything that matches. Otherwise lead with the usuals —
  // unless this room has none, in which case the full list IS the screen.
  const listSource = searching ? matches : usuals.length > 0 ? usuals : items;

  // Catalog rows still to add: the list, minus anything already in the basket (those
  // show in the basket section with a stepper, so they never appear twice).
  const addable = listSource.filter((i) => !basket.has(i.productKey));
  const hiddenCount = searching ? 0 : items.length - listSource.length;

  // Offer a freeform line only when the search finds no exact catalog match — the
  // guest clearly wants something the list doesn't have. Suppressed once that exact
  // name is already in the basket, so it can't be added twice.
  const exactMatch = matches.some((i) => i.productName.trim().toLowerCase() === q.toLowerCase());
  const canFreeform = searching && !exactMatch && !basket.has(freeformKey(q));

  // The recipient picker only earns its place with a real choice to make. One option
  // (or none) shows a plain line instead — no dropdown to tap through (PM-363).
  const recipientCount = (recipients?.people.length ?? 0) + (recipients?.buildings.length ?? 0);
  const showRecipientPicker = recipientCount >= 2;
  const soleRecipientName =
    recipientCount === 1
      ? (recipients?.people[0]?.name ?? recipients?.buildings[0]?.name ?? null)
      : null;

  const basketLines = [...basket.entries()];
  // A line whose quantity was cleared to 0 stays in the basket (only the stepper
  // removes at ≤0), so guard submit on it — otherwise the server's min(1) Zod rejects
  // the WHOLE basket with an opaque 422 and no hint which line (a dead end).
  const zeroLine = basketLines.find(([, l]) => l.quantity <= 0);
  const ready = basket.size > 0 && !zeroLine;

  function addCatalog(item: RequestableItem) {
    setBasket((prev) => {
      if (prev.has(item.productKey)) return prev;
      const next = new Map(prev);
      // Start from what this room usually gets. Nothing to go on → 1.
      next.set(item.productKey, {
        productKey: item.productKey,
        productName: item.productName,
        quantity: item.suggested?.quantity ?? 1,
      });
      return next;
    });
  }

  function addFreeform(name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    const key = freeformKey(trimmed);
    setBasket((prev) => {
      if (prev.has(key)) return prev;
      const next = new Map(prev);
      next.set(key, { productKey: null, productName: trimmed, quantity: 1 });
      return next;
    });
    // Clear the box so they can keep going — the added line is now pinned above.
    setQuery('');
  }

  function step(key: string, delta: number) {
    setBasket((prev) => {
      const current = prev.get(key);
      if (!current) return prev;
      const next = new Map(prev);
      // Stepping below one takes the line out, so a line can never ask for zero.
      if (current.quantity + delta <= 0) next.delete(key);
      else next.set(key, { ...current, quantity: current.quantity + delta });
      return next;
    });
  }

  function setQty(key: string, quantity: number) {
    setBasket((prev) => {
      const current = prev.get(key);
      if (!current) return prev;
      const next = new Map(prev);
      next.set(key, { ...current, quantity });
      return next;
    });
  }

  function remove(key: string) {
    setBasket((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  }

  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/room-qr/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The server scopes room + submitter from the grant; we only send the lines
        // and who the ask is for. The recipient id is re-checked against the org in the
        // RPC, so it can't address anyone outside it (PM-363).
        body: JSON.stringify({
          items: basketLines.map(([, line]) => ({
            productKey: line.productKey,
            productName: line.productName,
            quantity: line.quantity,
          })),
          recipientUserId: recipientValue.startsWith('u:') ? recipientValue.slice(2) : null,
          recipientLocationId: recipientValue.startsWith('b:') ? recipientValue.slice(2) : null,
        }),
        // Cap the wait, same as the grant mint in guest-upload — a fetch that never
        // settles (captive portal, dead warehouse wifi) would strand the guest on
        // "Asking…" with no error and no exit. A timeout lands in the catch.
        signal: AbortSignal.timeout(15000),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { requested?: number; failed?: number };
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        throw new Error(body?.error?.message ?? 'Could not send that ask. Please try again.');
      }
      // A basket is lenient server-side: some lines can land while others don't. Don't
      // claim success for the whole basket when some were dropped — tell the guest, and
      // clear the basket so a retry can't double-send the asks that DID land.
      const failed = body.data?.failed ?? 0;
      if (failed > 0) {
        const sent = body.data?.requested ?? 0;
        setBasket(new Map());
        setError(
          `Sent ${sent} — ${failed} couldn't be sent. Scan the code again to add ${failed === 1 ? 'it' : 'them'}.`,
        );
        setBusy(false);
        return;
      }
    } catch (err) {
      // An abort is a timeout, not a server refusal — say something actionable rather
      // than echoing "signal timed out", and deliberately do NOT promise the ask
      // didn't land: telling someone it failed when it succeeded is how the hub ends
      // up with two rows.
      const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
      setError(
        timedOut
          ? 'That took too long to confirm. Check your signal and try again.'
          : err instanceof Error
            ? err.message
            : 'Something went wrong. Please try again.',
      );
      setBusy(false);
      return;
    }
    // Outside the try: the write has landed. If onDone ever threw, catching it here
    // would show "something went wrong" over a successful ask and the guest would
    // send it twice.
    setBusy(false);
    onDone();
  }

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

  /** A picked line: name + a quantity stepper + remove. Shared by catalog and
   *  freeform lines so the basket reads the same however a line got in. */
  function basketRow(key: string, line: BasketLine) {
    return (
      <div
        key={key}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          width: '100%',
          border: '1px solid var(--pm-aqua-deep)',
          borderRadius: 12,
          padding: '10px 12px',
          background: 'color-mix(in oklch, var(--pm-aqua-deep) 7%, var(--pm-bg))',
        }}
      >
        <span style={{ flex: 1, minWidth: 0 }}>
          <span
            style={{
              display: 'block',
              fontWeight: 600,
              color: 'var(--pm-ink)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {line.productName}
          </span>
          {line.productKey === null && (
            /* Say plainly this is a new item so the guest isn't surprised the hub
               treats it differently — no target level, no shelf, a person decides. Neutral, not
               the violet move accent. */
            <span style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>New item</span>
          )}
        </span>
        <div className="ai-stepper" style={{ flex: '0 0 auto' }}>
          <button
            type="button"
            className="ai-stepper-btn"
            onClick={() => step(key, -1)}
            aria-label={`Fewer ${line.productName}`}
            disabled={busy}
          >
            −
          </button>
          <input
            className="ai-stepper-input"
            type="text"
            inputMode="numeric"
            aria-label={`How many ${line.productName}`}
            value={line.quantity}
            disabled={busy}
            onChange={(e) => {
              const v = e.target.value.replace(/[^0-9]/g, '');
              setQty(key, v === '' ? 0 : Number(v));
            }}
          />
          <button
            type="button"
            className="ai-stepper-btn"
            onClick={() => step(key, 1)}
            aria-label={`More ${line.productName}`}
            disabled={busy}
          >
            +
          </button>
        </div>
        <button
          type="button"
          onClick={() => remove(key)}
          aria-label={`Remove ${line.productName}`}
          disabled={busy}
          style={{
            flex: '0 0 auto',
            width: 30,
            height: 30,
            borderRadius: 999,
            border: '1px solid var(--pm-line)',
            background: 'transparent',
            color: 'var(--pm-ink-3)',
            fontSize: 17,
            lineHeight: 1,
            cursor: 'pointer',
          }}
        >
          ×
        </button>
      </div>
    );
  }

  /** A catalog row not yet in the basket: the whole row adds it, with a trailing
   *  "+" that reads as "add". */
  function addRow(item: RequestableItem) {
    return (
      <button
        key={item.productKey}
        type="button"
        onClick={() => addCatalog(item)}
        disabled={busy}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          width: '100%',
          textAlign: 'left',
          border: '1px solid var(--pm-line)',
          borderRadius: 12,
          padding: '10px 12px',
          font: 'inherit',
          background: 'var(--pm-elev)',
        }}
      >
        <span style={{ flex: 1, minWidth: 0 }}>
          <span
            style={{
              display: 'block',
              fontWeight: 600,
              color: 'var(--pm-ink)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {item.productName}
          </span>
          {item.suggested && (
            <span style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
              {item.suggested.basis === 'usual'
                ? `${room.name} usually gets ${item.suggested.quantity}`
                : `Last time ${room.name} got ${item.suggested.quantity}`}
            </span>
          )}
        </span>
        <span
          aria-hidden
          style={{
            flex: '0 0 auto',
            width: 30,
            height: 30,
            borderRadius: 999,
            border: '1px solid var(--pm-line)',
            display: 'grid',
            placeItems: 'center',
            fontSize: 17,
            lineHeight: 1,
            color: 'var(--pm-aqua-deep)',
          }}
        >
          +
        </span>
      </button>
    );
  }

  return (
    <main className="pm-room-qr-shell">
      <div className="pm-home-card pm-room-qr-card">
        {/* Named back, so the way out is obvious before you've read anything else. */}
        <button type="button" className="pm-room-qr-back" onClick={onBack} disabled={busy}>
          <span aria-hidden>‹</span> {room.name}
        </button>

        <h1 className="ai-sheet-title">What do you need in {room.name}?</h1>
        {/* Only promise what we can keep: it's approved or denied, so this can't
            say "sent". Whoever fulfils it decides. */}
        <p className="ai-sheet-sub">You&apos;ll get an answer here.</p>

        {/* Who does this go to (PM-363) — grouped so people and buildings never mix.
            A default is pre-filled so nobody is forced to choose; one-option orgs see a
            line instead of a picker (a lone choice is a tax, not a choice). */}
        {showRecipientPicker && (
          <label style={{ display: 'block', marginTop: 12 }}>
            <span className="ai-mate-label">Who does this go to?</span>
            <select
              value={recipientValue}
              onChange={(e) => setRecipientValue(e.target.value)}
              style={{
                width: '100%',
                border: '1px solid var(--pm-line)',
                borderRadius: 10,
                padding: '10px 12px',
                // ≥16px so iOS Safari doesn't auto-zoom on focus — phone-first surface.
                fontSize: 16,
                fontFamily: 'inherit',
                color: 'var(--pm-ink)',
                background: 'var(--pm-elev)',
                marginTop: 4,
              }}
            >
              {recipients!.people.length > 0 && (
                <optgroup label="People">
                  {recipients!.people.map((p) => (
                    <option key={p.id} value={recipientValueFor('user', p.id)}>
                      {p.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {recipients!.buildings.length > 0 && (
                <optgroup label="Buildings">
                  {recipients!.buildings.map((b) => (
                    <option key={b.id} value={recipientValueFor('building', b.id)}>
                      {b.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        )}
        {!showRecipientPicker && soleRecipientName && (
          <p className="ai-sheet-sub" style={{ marginTop: 6, fontSize: 13 }}>
            Goes to {soleRecipientName}.
          </p>
        )}

        {loading ? (
          <p className="ai-sheet-sub" aria-live="polite" style={{ marginTop: 12 }}>
            Loading what you can ask for…
          </p>
        ) : error && items.length === 0 ? (
          <>
            <div className="ai-error" role="alert">
              {error}
            </div>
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
              placeholder={
                items.length > 0 ? `Search ${items.length} items…` : 'Type what you need…'
              }
              aria-label="Search what you can ask for, or type a new item"
            />

            {/* The basket leads once it has anything: it's the thing being sent, so
                it stays put while the list below scrolls. */}
            {basket.size > 0 && (
              <>
                <span className="ai-mate-label">Your request</span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {basketLines.map(([key, line]) => basketRow(key, line))}
                </div>
              </>
            )}

            {/* No dead ends: nothing matched, so offer the freeform ask verbatim. */}
            {canFreeform && (
              <button
                type="button"
                onClick={() => addFreeform(q)}
                disabled={busy}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  width: '100%',
                  textAlign: 'left',
                  // Dashed to read as "not one of the stocked rows"; neutral, since a
                  // new item is informational, not the violet move accent.
                  border: '1px dashed var(--pm-line)',
                  borderRadius: 12,
                  padding: '10px 12px',
                  font: 'inherit',
                  color: 'var(--pm-ink)',
                  background: 'var(--pm-elev)',
                }}
              >
                <span style={{ flex: 1, minWidth: 0 }}>
                  Ask for “{q}”
                  <span style={{ display: 'block', fontSize: 13, color: 'var(--pm-ink-3)' }}>
                    New item — not stocked yet
                  </span>
                </span>
                <span
                  aria-hidden
                  style={{ flex: '0 0 auto', fontSize: 17, color: 'var(--pm-aqua-deep)' }}
                >
                  +
                </span>
              </button>
            )}

            {items.length === 0 && basket.size === 0 && !searching && (
              <p className="ai-sheet-sub" style={{ margin: '4px 0' }}>
                {room.name} has nothing set up to ask for yet — type what you need above.
              </p>
            )}

            {(usuals.length > 0 || addable.length > 0) && !searching && basket.size > 0 && (
              <span className="ai-mate-label">Add more</span>
            )}

            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                maxHeight: '40vh',
                overflowY: 'auto',
              }}
            >
              {addable.length === 0 && searching && !canFreeform ? (
                <p className="ai-sheet-sub" style={{ margin: '4px 0' }}>
                  Nothing matches &ldquo;{q}&rdquo;.
                </p>
              ) : (
                addable.map(addRow)
              )}
            </div>

            {/* The usuals are a shortcut, not the whole catalog — say what's behind
                the search box so nobody thinks the rest is missing. */}
            {hiddenCount > 0 && (
              <p className="ai-sheet-sub" style={{ fontSize: 12, margin: 0 }}>
                Search above for {hiddenCount} more {hiddenCount === 1 ? 'item' : 'items'}.
              </p>
            )}

            {/* A dead Ask button with no reason is a dead end — say what's missing when
                a line's quantity has been cleared to zero. */}
            {zeroLine && (
              <p className="ai-sheet-sub">Enter how many of {zeroLine[1].productName} you need.</p>
            )}

            {error && (
              <div className="ai-error" role="alert">
                {error}
              </div>
            )}

            <div style={{ display: 'flex', gap: 10 }}>
              <button type="button" className="pm-btn" onClick={onAddStock} disabled={busy}>
                + Add new stock
              </button>
              <button
                type="button"
                className="pm-btn is-aqua"
                onClick={() => void submit()}
                disabled={!ready || busy}
                style={{ flex: 1 }}
              >
                {busy ? 'Asking…' : basket.size > 1 ? `Ask · ${basket.size} items` : 'Ask'}
              </button>
            </div>
            {/* Your name is here so someone knows who to help, not so you're watched. */}
            <p className="ai-sheet-sub" style={{ fontSize: 12 }}>
              Asking as {submitterName} — so they know who it&apos;s for.
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
