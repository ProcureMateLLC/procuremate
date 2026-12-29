'use client';

// The Move tab: surplus→deficit room transfers. Driven by the SAME engine
// output (reorderBoard.rebalances) the dashboard attention summary derives from —
// when a building is whole but
// one room is below par while a sibling room is above par, we guide the user to
// move the surplus to the short room instead of buying. One source of truth.
//
// Each suggested move is one-click executable here (POST /api/inventory/[id]/transfer),
// so the Move tab isn't a dead end — it's the same transfer the Locations board and
// the inventory move dialog run.
//
// Restored after the v4 shop rebuild (#457) dropped it. "Buy is the last resort,
// moving is the first" — without this surface the app can only ever tell you to
// spend money, even when the stock is already in the building.
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import * as Sentry from '@sentry/nextjs';
import { useToast } from '@/components/ui/toast';
import { Spinner } from '@/components/ui/spinner';
import type { RebalanceLine } from '@/lib/buy/reorder-board';
import { matchesFocus } from '@/lib/buy/issue-links';
import { requestTransfer, TransferNetworkError } from '@/lib/inventory/transfer-request';

function roomLabel(room: string, building: string | null): string {
  return building ? `${building} · ${room}` : room;
}

export function MoveTab({
  lines,
  focus = null,
}: {
  lines: RebalanceLine[];
  /** `buildingId:productKey` from a dashboard deep-link — scroll to + flash it. */
  focus?: string | null;
}) {
  const router = useRouter();
  const toast = useToast();
  // Track each move by a stable key so one button's state doesn't leak to others.
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [done, setDone] = useState<Set<string>>(new Set());

  // Deep-link focus: when the dashboard sends us straight to one item, scroll its
  // card into view and flash a violet ring so the user lands on exactly what they
  // clicked instead of re-hunting the list. The flash fades on its own.
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  // The flash is DERIVED from the focus param; only its expiry is state
  // (react-hooks/set-state-in-effect). The effect keeps the DOM work: scroll
  // to the card, then let the highlight lapse.
  const focusMatch = focus ? lines.find((l) => matchesFocus(l, focus)) : undefined;
  const focusKey = focusMatch ? `${focusMatch.buildingId}:${focusMatch.productKey}` : null;
  const [expiredKey, setExpiredKey] = useState<string | null>(null);
  const flash = focusKey && focusKey !== expiredKey ? focusKey : null;
  useEffect(() => {
    if (!focusKey) return;
    cardRefs.current.get(focusKey)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const t = setTimeout(() => setExpiredKey(focusKey), 1800);
    return () => clearTimeout(t);
  }, [focusKey]);

  async function execute(
    key: string,
    fromItemId: string | undefined,
    toRoomId: string,
    quantity: number,
  ): Promise<void> {
    if (!fromItemId || busy.has(key) || done.has(key)) return;
    setBusy((p) => new Set(p).add(key));
    try {
      // Shared with Inventory's attention list so the two surfaces can never
      // execute two different moves.
      const outcome = await requestTransfer({ fromItemId, toRoomId, quantity });
      if (!outcome.ok) {
        toast.error(outcome.message);
        return;
      }
      toast.success('Moved');
      setDone((p) => new Set(p).add(key));
      router.refresh();
    } catch (err) {
      // Bare `catch {}` here blamed the network for everything — a changed
      // response shape or a bug in router.refresh() reached the user as "check
      // your connection" and reached operators as nothing at all. The split
      // below keeps that distinction: only non-transport failures are reported.
      console.error('move transfer failed', err);
      if (err instanceof TransferNetworkError) {
        toast.error('Move failed — check your connection');
      } else {
        Sentry.captureException(err);
        toast.error('Move failed — please try again');
      }
    } finally {
      setBusy((p) => {
        const n = new Set(p);
        n.delete(key);
        return n;
      });
    }
  }

  if (lines.length === 0) {
    return (
      <div className="px-6 py-10 text-center text-body-sm text-ink-3">
        Nothing to move right now — no room is overstocked while another runs low on the same item.
      </div>
    );
  }

  return (
    <div className="buy-grid">
      {lines.map((line) => {
        const cardKey = `${line.buildingId}:${line.productKey}`;
        const totalUnits = line.moves.reduce((s, m) => s + m.quantity, 0);
        return (
          <article
            key={cardKey}
            ref={(el) => {
              if (el) cardRefs.current.set(cardKey, el);
              else cardRefs.current.delete(cardKey);
            }}
            className={`buy-card mb-4 p-[22px] ${flash === cardKey ? 'is-focus-flash' : ''}`}
          >
            <header className="mb-2.5 flex items-center gap-2.5">
              <h3 className="m-0 flex-1 text-h4 font-bold">{line.productName}</h3>
              {/* `is-violet` is the internal-move accent across every surface. */}
              <span className="pm-pill is-violet font-bold">Move {totalUnits}</span>
            </header>

            <div className="flex flex-col gap-2">
              {line.moves.map((m) => {
                const key = `${line.productKey}:${m.fromRoomId}:${m.toRoomId}`;
                const isBusy = busy.has(key);
                const isDone = done.has(key);
                return (
                  <div
                    key={`${m.fromRoomId}:${m.toRoomId}`}
                    className="flex flex-wrap items-center gap-2 rounded-[var(--pm-r-sm)] border border-[var(--pm-violet-line)] bg-[var(--pm-violet-bg)] px-3 py-2.5 text-caption"
                  >
                    <span className="text-ink-2">Move</span>
                    <b className="text-ink">{m.quantity}</b>
                    <span className="text-ink-2">
                      from {roomLabel(m.fromRoomName, line.buildingName)}
                    </span>
                    <span aria-hidden className="font-bold text-[var(--pm-violet)]">
                      →
                    </span>
                    <span className="font-semibold text-ink">
                      {roomLabel(m.toRoomName, line.buildingName)}
                    </span>
                    <button
                      type="button"
                      className="pm-btn ml-auto px-3.5 py-1.5 text-caption"
                      disabled={isBusy || isDone || !m.fromItemId}
                      aria-busy={isBusy || undefined}
                      onClick={() => void execute(key, m.fromItemId, m.toRoomId, m.quantity)}
                    >
                      {isBusy && <Spinner size="sm" label="Moving" className="mr-1.5" />}
                      {isDone ? 'Moved ✓' : isBusy ? 'Moving…' : 'Move'}
                    </button>
                  </div>
                );
              })}
            </div>
          </article>
        );
      })}
    </div>
  );
}
