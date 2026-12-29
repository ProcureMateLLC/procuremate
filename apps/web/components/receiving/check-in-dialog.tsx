'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';

export interface DraftLine {
  key: string;
  mode: 'existing' | 'new';
  inventoryItemId?: string;
  displayName: string;
  quantity: number;
}

interface SearchHit {
  id: string;
  display_name: string;
  category: string | null;
  quantity_on_hand: number;
}

let keySeq = 0;
const nextKey = () => `l${++keySeq}`;

export function CheckInDialog({
  open,
  onClose,
  prefill,
  orderRecId: _orderRecId,
}: {
  open: boolean;
  onClose: () => void;
  prefill?: DraftLine[];
  // Accepted for future per-order affordances; v1 relies on server-side rec
  // matching in stockDelivery, so the dialog does not send it.
  orderRecId?: string;
}) {
  const router = useRouter();
  const toast = useToast();
  const [tab, setTab] = useState<'pick' | 'type'>('pick');
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);

  // Reset the sheet whenever it opens (or the prefill changes while open) —
  // adjusted during render (the documented pattern) instead of a setState-only
  // effect (react-hooks/set-state-in-effect).
  const [prevReset, setPrevReset] = useState<{ open: boolean; prefill: typeof prefill }>({
    open,
    prefill,
  });
  if (prevReset.open !== open || prevReset.prefill !== prefill) {
    setPrevReset({ open, prefill });
    if (open) {
      setLines(prefill ?? []);
      setTab('pick');
      setQuery('');
      setHits([]);
      setText('');
    }
  }

  // Debounced inventory search for the Pick tab.
  useEffect(() => {
    if (!open || tab !== 'pick' || query.trim().length < 2) {
      // Deferred one microtask — the effect body itself must not schedule
      // state updates synchronously (react-hooks/set-state-in-effect).
      queueMicrotask(() => setHits([]));
      return;
    }
    const t = setTimeout(() => {
      void (async () => {
        try {
          const res = await fetch(`/api/search?q=${encodeURIComponent(query.trim())}`);
          const json = (await res.json().catch(() => null)) as {
            data?: { inventory?: SearchHit[] };
          } | null;
          setHits(json?.data?.inventory ?? []);
        } catch {
          setHits([]);
        }
      })();
    }, 250);
    return () => clearTimeout(t);
  }, [open, tab, query]);

  if (!open) return null;

  function addExisting(hit: SearchHit) {
    setLines((prev) =>
      prev.some((l) => l.inventoryItemId === hit.id)
        ? prev
        : [
            ...prev,
            {
              key: nextKey(),
              mode: 'existing',
              inventoryItemId: hit.id,
              displayName: hit.display_name,
              quantity: 1,
            },
          ],
    );
    setQuery('');
    setHits([]);
  }

  function setQty(key: string, qty: number) {
    setLines((prev) =>
      prev.map((l) => (l.key === key ? { ...l, quantity: Math.max(1, Math.trunc(qty) || 1) } : l)),
    );
  }

  function removeLine(key: string) {
    setLines((prev) => prev.filter((l) => l.key !== key));
  }

  async function parseText() {
    if (text.trim().length < 2 || busy) return;
    setBusy(true);
    try {
      const res = await fetch('/api/receiving/parse-lines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: text.trim() }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { lines?: { display_name: string; quantity: number }[] };
      } | null;
      if (!res.ok || !json?.ok) throw new Error('Could not read that.');
      const parsed = (json.data?.lines ?? []).map((l) => ({
        key: nextKey(),
        mode: 'new' as const,
        displayName: l.display_name,
        quantity: l.quantity,
      }));
      if (parsed.length === 0) {
        toast.show({
          variant: 'info',
          title: 'Nothing found',
          description: 'Try naming items and quantities.',
        });
      }
      setLines((prev) => [...prev, ...parsed]);
      setText('');
      setTab('pick');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not read that.');
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (lines.length === 0 || busy) return;
    setBusy(true);
    try {
      const payload = {
        lines: lines.map((l) =>
          l.mode === 'existing'
            ? { mode: 'existing', inventory_item_id: l.inventoryItemId, quantity: l.quantity }
            : { mode: 'new', display_name: l.displayName, quantity: l.quantity },
        ),
      };
      const res = await fetch('/api/receiving/check-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { unmatched?: string[] };
        error?: { message?: string };
      } | null;
      if (res.status === 400 && (json?.data?.unmatched?.length ?? 0) > 0) {
        toast.show({
          variant: 'info',
          title: "Couldn't match some items",
          description: `Remove or rename: ${json!.data!.unmatched!.join(', ')}`,
        });
        return;
      }
      if (!res.ok || !json?.ok) throw new Error(json?.error?.message ?? 'Could not check in.');
      toast.success('Checked in', 'Added to Receiving — place it when ready.');
      onClose();
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not check in.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="ai-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      onClick={busy ? undefined : onClose}
    >
      <div className="ai-sheet" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
        <div className="ai-sheet-head">
          <div>
            <div className="ai-sheet-title">What arrived?</div>
            <div className="ai-sheet-sub">
              Pick items or type what came in. It lands in Receiving to place.
            </div>
          </div>
        </div>

        <div style={{ display: 'grid', gap: 12, padding: '4px 20px 20px' }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className={`pm-btn ${tab === 'pick' ? 'is-aqua' : ''}`}
              onClick={() => setTab('pick')}
            >
              Pick items
            </button>
            <button
              type="button"
              className={`pm-btn ${tab === 'type' ? 'is-aqua' : ''}`}
              onClick={() => setTab('type')}
            >
              Type it
            </button>
          </div>

          {tab === 'pick' ? (
            <div style={{ position: 'relative' }}>
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search your items…"
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: '1px solid var(--pm-line)',
                  background: 'var(--pm-elev)',
                  color: 'var(--pm-ink)',
                  fontFamily: 'inherit',
                  fontSize: 14,
                }}
              />
              {hits.length > 0 ? (
                <div
                  className="pm-home-card"
                  style={{ marginTop: 6, padding: 6, maxHeight: 200, overflowY: 'auto' }}
                >
                  {hits.map((h) => (
                    <button
                      key={h.id}
                      type="button"
                      className="pm-home-row"
                      style={{
                        width: '100%',
                        textAlign: 'left',
                        cursor: 'pointer',
                        background: 'none',
                        border: 'none',
                      }}
                      onClick={() => addExisting(h)}
                    >
                      <span
                        style={{ flex: 1, minWidth: 0, fontWeight: 700, color: 'var(--pm-ink)' }}
                      >
                        {h.display_name}
                      </span>
                      <span style={{ color: 'var(--pm-ink-3)', fontSize: 13 }}>
                        on hand {h.quantity_on_hand}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              <textarea
                rows={4}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="e.g. 3 cases gloves, 2 boxes masks, 5 bottles hand soap"
                style={{
                  resize: 'vertical',
                  width: '100%',
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: '1px solid var(--pm-line)',
                  background: 'var(--pm-elev)',
                  color: 'var(--pm-ink)',
                  fontFamily: 'inherit',
                  fontSize: 14,
                }}
              />
              <button
                type="button"
                className="pm-btn is-aqua"
                disabled={busy || text.trim().length < 2}
                onClick={() => void parseText()}
              >
                Read it
              </button>
            </div>
          )}

          {lines.length > 0 ? (
            <div className="pm-home-card" style={{ padding: 6 }}>
              {lines.map((l) => (
                <div key={l.key} className="pm-home-row">
                  <span style={{ flex: 1, minWidth: 0, fontWeight: 700, color: 'var(--pm-ink)' }}>
                    {l.displayName}
                  </span>
                  <input
                    type="number"
                    min={1}
                    value={l.quantity}
                    onChange={(e) => setQty(l.key, Number(e.target.value))}
                    aria-label={`Quantity for ${l.displayName}`}
                    style={{
                      width: 68,
                      padding: '6px 8px',
                      borderRadius: 8,
                      border: '1px solid var(--pm-line)',
                      background: 'var(--pm-elev)',
                      color: 'var(--pm-ink)',
                      fontFamily: 'inherit',
                      fontSize: 14,
                    }}
                  />
                  <button
                    type="button"
                    className="pm-btn"
                    style={{ flex: '0 0 auto' }}
                    onClick={() => removeLine(l.key)}
                    aria-label={`Remove ${l.displayName}`}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          <button
            type="button"
            className="pm-btn is-aqua"
            style={{ justifyContent: 'center', minHeight: 46 }}
            disabled={busy || lines.length === 0}
            onClick={() => void submit()}
          >
            Check in{' '}
            {lines.length > 0 ? `${lines.length} ${lines.length === 1 ? 'item' : 'items'}` : ''}
          </button>

          <a
            href="/buy?tab=receiving&add=1&mode=invoice"
            className="pm-btn"
            style={{ justifyContent: 'center' }}
          >
            Have an invoice? Upload it
          </a>
        </div>
      </div>
    </div>
  );
}
