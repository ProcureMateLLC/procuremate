'use client';

import { useEffect, useRef, useState } from 'react';
import type { UsualItem } from '@/lib/requests/usuals';

/** A location you can request stock from. */
export interface ComposeSource {
  id: string;
  name: string;
}

/** One line of a request: a product and how many of it. `productKey` is a
 *  canonical_item_id for a catalog product, or null for a freeform / non-catalog
 *  ask the org doesn't track yet (PM-366). */
export interface RequestLine {
  productKey: string | null;
  productName: string;
  quantity: number;
}

/**
 * Making a request, from inside the app (PM-340).
 *
 * The shelf QR covers someone standing in a supply closet. It does not cover the
 * manager at a desk who needs stock from somewhere else — until now they had to go
 * find a QR code, which is daft.
 *
 * A run to the hub is a basket, not one thing: you are out of gloves AND wipes AND
 * briefs, and asking three times over is the WhatsApp message we are replacing. So
 * this is a basket — tap each usual to drop it in at its habitual quantity, nudge
 * any number, send once. Nobody makes three requests to restock one closet.
 *
 * You ask on behalf of a building — your own if you have one, any satellite
 * otherwise — and the hub fulfils it, the same way the guest shelf flow works. So the
 * picker is which building this is FOR, defaulted to yours; it never shows the hub,
 * which fulfils rather than asks.
 *
 * You do not pick a destination room. Nobody thinks in rooms when they need soap;
 * they think "we're out." Each line lands on the building's shelf that already stocks
 * that product, so the screen is just: what, how many, for where — and the last one is
 * usually already right.
 *
 * The quantity is pre-filled but never asserted: "usually 12" only when the
 * history has seen it more than once, "last time, 7" for a single sighting, and
 * nothing at all when there is nothing to go on. Defaults get rubber-stamped, so a
 * wrong one writes itself into the counts without anyone deciding.
 */
export function RequestCompose({
  usuals,
  catalog,
  sources,
  defaultSourceId,
  onSend,
  onClose,
}: {
  /** What's usually requested here, each with its habitual quantity. */
  usuals: UsualItem[];
  /** Everything that can be requested — what "Something else…" searches. Defaults
   *  to the usuals when the caller has no wider list to give (the live catalog is
   *  PM-341); search then narrows the usuals, which still beats a dead box. */
  catalog?: UsualItem[];
  /** Locations that can fulfil — the hub and any sibling location. */
  sources: ComposeSource[];
  /** The one to start on. The hub, usually; the requester never has to think about it. */
  defaultSourceId?: string;
  onSend: (req: {
    fromLocationId: string;
    items: RequestLine[];
    note?: string;
  }) => Promise<void> | void;
  onClose: () => void;
}) {
  const [fromId, setFromId] = useState(defaultSourceId ?? sources[0]?.id ?? '');
  // The basket: line key → line. A Map keeps insertion order, so the basket reads
  // back in the order things were added. The key is the canonical id for a catalog
  // product, or a name-derived key for a freeform ask so it can't double up.
  const [basket, setBasket] = useState<Map<string, RequestLine>>(new Map());
  const [note, setNote] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, busy]);

  const source = sources.find((s) => s.id === fromId);
  const count = basket.size;

  // Search reaches the whole catalog; with none supplied it narrows the usuals.
  // De-duped by productKey in case the catalog already contains the usuals.
  const searchable = catalog ?? usuals;
  const q = query.trim();
  const searching = q !== '';
  const matches = searching
    ? searchable.filter((u) => u.productName.toLowerCase().includes(q.toLowerCase()))
    : [];

  // No dead ends (PM-366): offer a freeform line when the search finds no exact
  // catalog match — the user wants something the org doesn't track yet.
  const freeformKey = `freeform:${q.toLowerCase()}`;
  const exactMatch = searchable.some((u) => u.productName.trim().toLowerCase() === q.toLowerCase());
  const canFreeform = searching && !exactMatch && !basket.has(freeformKey);
  // Freeform lines already in the basket — they aren't in the usuals/catalog, so they
  // need their own rows to stay visible.
  const freeformLines = [...basket.entries()].filter(([, line]) => line.productKey === null);

  /** Drop a usual in at its habitual quantity — nothing to go on → 1. */
  function add(u: UsualItem) {
    setBasket((prev) => {
      if (prev.has(u.productKey)) return prev;
      const next = new Map(prev);
      next.set(u.productKey, {
        productKey: u.productKey,
        productName: u.productName,
        quantity: u.suggested?.quantity ?? 1,
      });
      return next;
    });
  }

  /** Add a freeform, non-catalog line by the typed name (PM-366). */
  function addFreeform(name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    const key = `freeform:${trimmed.toLowerCase()}`;
    setBasket((prev) => {
      if (prev.has(key)) return prev;
      const next = new Map(prev);
      next.set(key, { productKey: null, productName: trimmed, quantity: 1 });
      return next;
    });
    setQuery('');
  }

  /** Nudge a line's quantity; stepping below one takes it out of the basket, so a
   *  line can never be sent asking for zero. */
  function step(key: string, delta: number) {
    setBasket((prev) => {
      const current = prev.get(key);
      if (current === undefined) return prev;
      const next = new Map(prev);
      if (current.quantity + delta <= 0) next.delete(key);
      else next.set(key, { ...current, quantity: current.quantity + delta });
      return next;
    });
  }

  async function send() {
    if (count === 0 || busy) return;
    const items: RequestLine[] = [...basket.values()];
    setBusy(true);
    try {
      await onSend({ fromLocationId: fromId, items, note: note.trim() || undefined });
    } finally {
      setBusy(false);
    }
  }

  /** One item row — a tap-to-add button, or a quantity stepper once it's in the
   *  basket. Shared by the usuals list and the search results so a picked item
   *  looks and behaves the same wherever it's shown. */
  function renderRow(u: UsualItem) {
    const line = basket.get(u.productKey);
    if (line !== undefined) {
      return (
        <div key={u.productKey} className="rc-usual-row is-picked">
          <span className="rc-usual-name">{u.productName}</span>
          <div className="rc-basket-qty">
            <button
              type="button"
              className="rc-mini-step"
              aria-label={`Fewer ${u.productName}`}
              onClick={() => step(u.productKey, -1)}
            >
              −
            </button>
            <span className="rc-mini-num" aria-live="polite">
              {line.quantity}
            </span>
            <button
              type="button"
              className="rc-mini-step"
              aria-label={`More ${u.productName}`}
              onClick={() => step(u.productKey, 1)}
            >
              +
            </button>
          </div>
        </div>
      );
    }
    return (
      <button key={u.productKey} type="button" className="rc-usual-row" onClick={() => add(u)}>
        <span className="rc-usual-name">{u.productName}</span>
        {u.suggested && (
          <span className="rc-usual-qty">
            {u.suggested.basis === 'usual' ? 'usually' : 'last time'} {u.suggested.quantity}
          </span>
        )}
        <span className="rc-usual-go" aria-hidden>
          +
        </span>
      </button>
    );
  }

  /** A freeform line in the basket — a non-catalog ask, stepper + remove, flagged so
   *  it reads as a new item the hub will decide on. */
  function renderFreeformRow(key: string, line: RequestLine) {
    return (
      <div key={key} className="rc-usual-row is-picked">
        <span className="rc-usual-name">
          {line.productName}
          <span className="pm-pill" style={{ marginLeft: 8 }}>
            New item
          </span>
        </span>
        <div className="rc-basket-qty">
          <button
            type="button"
            className="rc-mini-step"
            aria-label={`Fewer ${line.productName}`}
            onClick={() => step(key, -1)}
          >
            −
          </button>
          <span className="rc-mini-num" aria-live="polite">
            {line.quantity}
          </span>
          <button
            type="button"
            className="rc-mini-step"
            aria-label={`More ${line.productName}`}
            onClick={() => step(key, 1)}
          >
            +
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="req-scrim" role="dialog" aria-modal="true" aria-labelledby="ask-title">
      <div className="req-sheet" ref={ref}>
        <h2 id="ask-title" className="req-sheet-title">
          What do you need?
        </h2>

        {/* Which building this is for — only shown when there's a real choice; one
            building needs no picker. */}
        {sources.length > 1 && (
          <>
            <label className="req-sheet-label" style={{ marginTop: 14 }} htmlFor="ask-from">
              Request for
            </label>
            <select
              id="ask-from"
              className="rc-select"
              value={fromId}
              onChange={(e) => setFromId(e.target.value)}
            >
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </>
        )}

        {/* Searching hides the usuals label — the list below is now the whole
            catalog narrowed, not "your usuals". */}
        {!searching && <div className="rc-lbl">Your usuals</div>}

        {!searching && usuals.length === 0 && freeformLines.length === 0 ? (
          /* No history means no guesses. Say so plainly rather than showing an
             empty strip that looks broken. */
          <p className="req-sheet-sub">Nothing requested here yet. Search for what you need.</p>
        ) : (
          <div className="rc-usuals">
            {/* Freeform lines lead so a new item can't scroll out of sight. */}
            {freeformLines.map(([key, line]) => renderFreeformRow(key, line))}
            {(searching ? matches : usuals).map(renderRow)}
            {searching && matches.length === 0 && !canFreeform && (
              <p className="req-sheet-sub">Nothing matches “{query.trim()}”.</p>
            )}
          </div>
        )}

        {/* A real input — was a static div, so it couldn't be typed into. Search
            is the fallback, not the road: it costs a name you have to remember
            and spell, which is why the usuals lead. */}
        <input
          className="rc-search"
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Something else…"
          aria-label="Search for something to request"
        />

        {/* No dead ends (PM-366): the search found nothing, so let them ask for it
            anyway — the hub sees a new item and decides what to do. */}
        {canFreeform && (
          <button type="button" className="rc-freeform-add" onClick={() => addFreeform(q)}>
            <span className="rc-usual-name">
              Ask for “{q}”<span className="rc-freeform-hint">New item — not stocked yet</span>
            </span>
            <span className="rc-usual-go" aria-hidden>
              +
            </span>
          </button>
        )}

        <label className="req-sheet-label" htmlFor="ask-note">
          Note (optional)
        </label>
        <textarea
          id="ask-note"
          className="req-textarea"
          rows={2}
          value={note}
          placeholder="Anything they should know?"
          onChange={(e) => setNote(e.target.value)}
        />

        {source && count > 0 && (
          <p className="req-sheet-note">
            Requesting for {source.name}. They&apos;ll get back to you.
          </p>
        )}

        <div className="req-sheet-actions">
          <button type="button" className="pm-btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="pm-btn is-primary"
            onClick={() => void send()}
            disabled={count === 0 || busy}
          >
            {busy ? 'Sending…' : count > 1 ? `Send request · ${count} items` : 'Send request'}
          </button>
        </div>
      </div>
    </div>
  );
}
