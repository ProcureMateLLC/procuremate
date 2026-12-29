'use client';

/**
 * Inventory Timeline (PM-266 Phase 1) — a per-item, newest-first event stream on
 * the item detail page. It's the source of truth + accountability surface: each
 * row shows what moved, who moved it, where, the running balance, and whether it
 * was flagged.
 *
 * Shares the History timeline's hx-* vocabulary (day spine + node + delta +
 * balance bar) through `components/history/timeline-primitives.tsx`, plus the
 * .pm-pill source badge. Data comes from
 * `GET /api/inventory/[id]/timeline` (the server route) via TanStack Query, so the
 * section degrades to a calm loading/empty/error state until that route lands.
 *
 * Tone/label/grouping logic is pure + unit-tested in lib/inventory/timeline.ts;
 * this file is presentation + the fetch shell.
 */

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Skeleton } from '@/components/ui/skeleton';
import { queryKeys } from '@/lib/query-keys';
import {
  type TimelineEvent,
  eventTone,
  headline,
  subtitleParts,
  changeSourceText,
  pillToneClass,
  isQuiet,
  groupEventsByDay,
  dayKey,
} from '@/lib/inventory/timeline';
import { useMounted } from '@/components/shared/use-mounted';
import { BalanceBar, nodeIcon, relTime } from '@/components/history/timeline-primitives';

type Envelope<T> = { ok: true; data: T } | { ok: false; error: { message: string; code?: string } };

async function fetchTimeline(itemId: string): Promise<TimelineEvent[]> {
  const res = await fetch(`/api/inventory/${itemId}/timeline`, {
    headers: { accept: 'application/json' },
  });
  const body = (await res.json()) as Envelope<{ events: TimelineEvent[] }>;
  if (!res.ok || !body.ok) {
    throw new Error(body.ok ? `Request failed (${res.status})` : body.error.message);
  }
  return body.data.events;
}

function dayLabel(iso: string): string {
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  if (dayKey(iso) === dayKey(today.toISOString())) return 'Today';
  if (dayKey(iso) === dayKey(yest.toISOString())) return 'Yesterday';
  return new Date(iso).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function TimelineRow({ event, mounted }: { event: TimelineEvent; mounted: boolean }) {
  const tone = eventTone(event);
  const quiet = isQuiet(event);
  const subtitle = subtitleParts(event).join(' · ');
  // A pill renders for any sourced row, and always for flagged/variance rows so
  // the is-err/is-warn accountability emphasis is never lost.
  const showPill = Boolean(event.source) || event.flagged || event.type === 'variance';
  const pillText = event.flagged
    ? event.source
      ? `Flagged · ${changeSourceText(event.source, event.automatic)}`
      : 'Flagged'
    : event.source
      ? changeSourceText(event.source, event.automatic)
      : event.type === 'variance'
        ? 'Variance'
        : '';
  // hx-ev--{tone} matches the History timeline; static (non-link) rows.
  const cls = `hx-ev is-static hx-ev--${tone}`;

  return (
    <div className={cls}>
      <span className={`hx-node hx-node--${tone}`} aria-hidden>
        {nodeIcon(tone)}
      </span>
      <div className="hx-ev-body">
        <div className="hx-ev-top">
          <span className="hx-ev-name">{headline(event)}</span>
          <span className="hx-ev-when">
            {mounted ? <span className="hx-ev-rel">{relTime(event.at)}</span> : null}
            <span className="hx-ev-time">{timeLabel(event.at)}</span>
          </span>
        </div>
        <div className="hx-ev-detail">
          {!quiet && event.delta !== 0 ? (
            <span className={`hx-delta hx-delta--${tone}`}>
              {event.delta > 0 ? '+' : ''}
              {event.delta}
            </span>
          ) : null}
          {subtitle ? <span className="hx-qty">{subtitle}</span> : null}
          {!quiet && event.delta !== 0 ? (
            <BalanceBar before={event.before} after={event.after} tone={tone} />
          ) : null}
          {showPill ? (
            <span className={pillToneClass(event)} style={{ marginLeft: 'auto' }}>
              {pillText}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function StateCard({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="pm-scard"
      style={{
        padding: '32px 20px',
        textAlign: 'center',
        color: 'var(--pm-ink-2)',
        fontSize: 13.5,
      }}
    >
      {children}
    </div>
  );
}

export function InventoryTimeline({ itemId }: { itemId: string }) {
  // Relative timestamps are client-only; gate on mount and tick every minute so
  // "2m ago" stays honest.
  const mounted = useMounted();
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: queryKeys.inventoryTimeline(itemId),
    queryFn: () => fetchTimeline(itemId),
  });

  const groups = groupEventsByDay(data ?? []);

  return (
    <section className="pm-card is-white" style={{ marginBottom: 18 }}>
      <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 2 }}>Activity timeline</div>
      <div style={{ fontSize: 13, color: 'var(--pm-ink-3)', marginBottom: 14 }}>
        Every count change for this item — who, where, and when.
      </div>

      {isLoading ? (
        <div aria-label="Loading activity" style={{ display: 'grid', gap: 10 }}>
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} style={{ height: 72 }} />
          ))}
        </div>
      ) : isError ? (
        <StateCard>
          <div style={{ marginBottom: 12 }}>
            Couldn&apos;t load activity{error instanceof Error ? ` — ${error.message}` : ''}.
          </div>
          <button type="button" className="pm-btn is-ghost" onClick={() => void refetch()}>
            Try again
          </button>
        </StateCard>
      ) : groups.length === 0 ? (
        <StateCard>No activity yet.</StateCard>
      ) : (
        <div className="hx">
          <div className="hx-tl">
            {groups.map((g) => (
              <section className="hx-day" key={g.key}>
                <div className="hx-day-head">
                  <span className="hx-day-label">{dayLabel(g.at)}</span>
                  <span className="hx-day-count">{g.events.length}</span>
                </div>
                <div className="hx-events">
                  {g.events.map((e) => (
                    <TimelineRow key={e.id} event={e} mounted={mounted} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
