'use client';

/**
 * History — a horizontal timeline rail with the detail list beneath it.
 *
 *  - Rail (top): events plotted left→right along a horizontal line, newest first,
 *    grouped by day, color-coded by kind. The newest event is tagged "Latest".
 *  - List (below): the full detail feed — day-grouped on a colored spine, each
 *    event with a type-coded node, delta pill, and before→after balance bar.
 *    Item rows link to /inventory/[id]; transfers show qty + from→to room chips.
 *  - Clicking an event in EITHER view opens the same detail dialog (PM-434):
 *    the full story plus, for camera events, the captured snapshot.
 *
 * Pure presentation: the server component does all the data work (balance
 * reconstruction, transfer collapse, burst grouping, filtering) and passes
 * serialized rows in, already newest-first.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { EventDetailDialog } from './event-detail-dialog';
import { useMounted } from '@/components/shared/use-mounted';
import { BalanceBar, nodeIcon, relTime } from './timeline-primitives';

/** The camera evidence behind an event, in the shape its ledger stores it:
 *  an agent inference keeps a durable storage path (re-signed on demand),
 *  a webcam capture keeps a long-lived signed URL. */
export type TimelineSnapshot =
  | { kind: 'inference'; resultId: string; initialUrl: string | null; hasDurablePath: boolean }
  | { kind: 'camera_event'; url: string };

export interface TimelineRow {
  id: string;
  kind: 'change' | 'transfer' | 'camera_info';
  name: string;
  detail?: string;
  when: string; // ISO timestamp
  // change rows
  itemId?: string | null;
  delta?: number;
  before?: number;
  after?: number;
  source?: string | null;
  sourceLabel?: string;
  count?: number;
  note?: string | null;
  // transfer rows
  quantity?: number;
  fromRoomName?: string;
  toRoomName?: string;
  // actor + room ids for drill-down chips (optional; populated by the page)
  actorId?: string | null;
  actorName?: string | null;
  roomId?: string | null;
  roomName?: string | null;
  fromRoomId?: string | null;
  toRoomId?: string | null;
  /** Camera evidence for the detail view; null/absent when none was stored. */
  snapshot?: TimelineSnapshot | null;
  /** Correction rows: the change this row reverses (PM-451). */
  undoOfChangeId?: string | null;
  /** True when a later correction reversed this row (PM-451). */
  undone?: boolean;
  /** Raw change ids the Undo action reverses; absent when undo isn't offered.
   *  A grouped burst carries every folded id so one tap reverses the whole
   *  visible entry (PM-451). */
  undoIds?: string[] | null;
}

type Tone = 'in' | 'out' | 'move' | 'adjust' | 'neutral';

/** Shared with the detail dialog so both color the event the same way. */
export function timelineTone(r: TimelineRow): Tone {
  return toneOf(r);
}

function toneOf(r: TimelineRow): Tone {
  if (r.kind === 'transfer') return 'move';
  if (r.kind === 'camera_info') return 'neutral';
  const d = r.delta ?? 0;
  // A manual hand-edit gets its own amber tone; camera/delivery inflows and
  // outflows keep green/red.
  if (r.source === 'manual') return 'adjust';
  if (d > 0) return 'in';
  if (d < 0) return 'out';
  return 'neutral';
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Day bucket key. Once mounted we key by the viewer's LOCAL calendar day so
// grouping matches their timezone; during SSR + the first client render we key
// off the raw UTC date in the ISO string. Both server and first render must
// agree byte-for-byte or the group structure mismatches on hydration — a local
// key would bucket near-midnight events onto different days server vs client
// (server runs in UTC), which is the PM-319 hydration error.
function dayKey(iso: string, local: boolean): string {
  if (!local) return iso.slice(0, 10); // "YYYY-MM-DD" (UTC) straight from the ISO
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayLabel(iso: string, local: boolean): string {
  if (!local) {
    // Deterministic UTC label for SSR / pre-hydration: pure arithmetic, no
    // `Date.now()`, no locale, no timezone — so it can't diverge server↔client
    // (even Intl formatting can differ across server/browser ICU versions).
    const d = new Date(iso);
    return `${WEEKDAYS[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  }
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  if (dayKey(iso, true) === dayKey(today.toISOString(), true)) return 'Today';
  if (dayKey(iso, true) === dayKey(yest.toISOString(), true)) return 'Yesterday';
  return new Date(iso).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

function timeLabel(iso: string, local: boolean): string {
  if (local) {
    return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  // Deterministic UTC clock for SSR / pre-hydration (see dayLabel).
  const d = new Date(iso);
  const minutes = d.getUTCMinutes().toString().padStart(2, '0');
  const hour24 = d.getUTCHours();
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${minutes} ${hour24 < 12 ? 'AM' : 'PM'}`;
}

const rowDomId = (id: string) => `hx-row-${id}`;

// ── Inline icon only this timeline needs (the shared ones live in timeline-primitives) ──
function IconCamera() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M3 8.5A1.5 1.5 0 0 1 4.5 7h2L8 5h8l1.5 2h2A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-9Z"
        stroke="currentColor"
        strokeWidth="1.7"
      />
      <circle cx="12" cy="13" r="3.2" stroke="currentColor" strokeWidth="1.7" />
    </svg>
  );
}

export function HistoryTimeline({
  rows,
  currentFilter = {},
}: {
  rows: TimelineRow[];
  currentFilter?: Record<string, string>;
}) {
  // Build a /timeline href that keeps the current filters and sets one more, so
  // clicking a person or room drills in without dropping the range/source/etc.
  function drillHref(key: 'person' | 'location', value: string): string {
    const sp = new URLSearchParams(currentFilter);
    sp.set(key, value);
    return `/timeline?${sp.toString()}`;
  }

  // Relative timestamps are client-only (Date.now()); gate on mount to avoid a
  // hydration mismatch, and tick every minute so "2m ago" stays honest.
  const mounted = useMounted();
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);

  // The row currently focused from the rail (scrolled-to + highlighted).
  const [activeId, setActiveId] = useState<string | null>(null);

  // The event whose detail dialog is open — either view opens the same one.
  const [detailRow, setDetailRow] = useState<TimelineRow | null>(null);

  // Rows arrive newest-first; the very first one is "Latest".
  const latestId = rows[0]?.id ?? null;

  // The rail reads chronologically left→right (oldest → newest), so the newest
  // event sits on the right edge. Scroll there on load so recent activity shows.
  const railRows = useMemo(() => [...rows].reverse(), [rows]);
  const trackRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = trackRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [railRows]);

  const groups = useMemo(() => {
    const out: { key: string; label: string; when: string; rows: TimelineRow[] }[] = [];
    for (const r of rows) {
      const k = dayKey(r.when, mounted);
      const g = out[out.length - 1];
      if (g?.key === k) g.rows.push(r);
      else out.push({ key: k, label: dayLabel(r.when, mounted), when: r.when, rows: [r] });
    }
    return out;
  }, [rows, mounted]);

  function focusRow(id: string) {
    setActiveId(id);
    document.getElementById(rowDomId(id))?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // Both views open the same detail. Rail clicks also keep their old focus
  // behavior so the matching list row is highlighted when the dialog closes.
  function openDetail(r: TimelineRow) {
    setActiveId(r.id);
    setDetailRow(r);
  }

  return (
    <div className="hx">
      {/* ── Horizontal timeline rail (one continuous line) ─────────────
          Command rail: the hero of the page. Each node carries a detail
          card that alternates above / below the line (by index parity) so
          the timeline itself shows the item, route, delta and time — not
          just a dot. Clicking a node opens the event detail and focuses
          its row in the list. */}
      <div className="hx-rail">
        <div className="hx-rail-track" ref={trackRef}>
          <div className="hx-rail-nodes" role="list" aria-label="Event timeline">
            {railRows.map((r, i) => {
              const tone = toneOf(r);
              const prev = railRows[i - 1];
              const firstOfDay = !prev || dayKey(r.when, mounted) !== dayKey(prev.when, mounted);
              const isLatest = r.id === latestId;
              const place = i % 2 === 0 ? 'is-above' : 'is-below';
              const label = `${r.name} · ${timeLabel(r.when, mounted)}`;
              // Build the class list by join (not an in-template conditional
              // string) so the Tailwind Prettier plugin can't strip the space.
              const cls = ['hx-rail-node', `hx-rail-node--${tone}`, place]
                .concat(activeId === r.id ? ['is-active'] : [])
                .concat(isLatest ? ['is-latest'] : [])
                .join(' ');
              return (
                <button
                  key={r.id}
                  type="button"
                  role="listitem"
                  className={cls}
                  title={label}
                  aria-label={label}
                  onClick={() => {
                    focusRow(r.id);
                    openDetail(r);
                  }}
                >
                  <span className="hx-rail-daycap">
                    {firstOfDay ? dayLabel(r.when, mounted) : ''}
                  </span>
                  <span className="hx-rail-card" aria-hidden>
                    <span className="hx-rail-card-top">
                      {isLatest ? <span className="hx-latest">Latest</span> : null}
                      <span className="hx-rail-card-name">{r.name}</span>
                    </span>
                    <span className="hx-rail-card-detail">
                      {r.kind === 'transfer' ? (
                        <>
                          <span className="hx-qty">
                            {r.quantity} {r.quantity === 1 ? 'unit' : 'units'}
                          </span>
                          <span className="hx-route">
                            <span className="hx-room">{r.fromRoomName}</span>
                            <span className="hx-route-arrow">→</span>
                            <span className="hx-room">{r.toRoomName}</span>
                          </span>
                        </>
                      ) : r.kind === 'camera_info' ? (
                        <>
                          <span className="hx-qty">No count change</span>
                          <span className={`hx-src hx-src--${tone}`}>
                            <IconCamera /> Camera
                          </span>
                        </>
                      ) : (
                        <>
                          <span className={`hx-delta hx-delta--${tone}`}>
                            {(r.delta ?? 0) > 0 ? '+' : ''}
                            {r.delta}
                          </span>
                          <span className={`hx-src hx-src--${tone}`}>
                            {r.source === 'camera' ? <IconCamera /> : null}
                            {r.sourceLabel}
                          </span>
                        </>
                      )}
                      <span className="hx-rail-card-time">{timeLabel(r.when, mounted)}</span>
                    </span>
                  </span>
                  <span className="hx-rail-dot" aria-hidden>
                    {nodeIcon(tone)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* ── Detail list ────────────────────────────────────────────── */}
      <div className="hx-tl">
        {groups.map((g) => (
          <section className="hx-day" key={g.key}>
            <div className="hx-day-head">
              <span className="hx-day-label">{g.label}</span>
              <span className="hx-day-count">{g.rows.length}</span>
            </div>
            <div className="hx-events">
              {g.rows.map((r) => {
                const tone = toneOf(r);
                const isLatest = r.id === latestId;
                // The row is a container (not a full-bleed link) so the item name,
                // actor, and room can each be their own drill-down target without
                // nesting interactive elements inside an anchor. The container
                // itself opens the detail dialog; clicks that land on an inner
                // link/button keep their own meaning.
                const cls = `hx-ev hx-ev--${tone}${activeId === r.id ? ' is-active' : ''}`;

                // Who/what did it. When no person is known, the source pill next
                // to this already says what did it — repeating the label here
                // read as a bug ("Manual adjustment" twice, PM-434), so only a
                // transfer keeps its "System" attribution.
                const actorNode =
                  r.actorName != null && r.actorId ? (
                    <Link className="hx-actor is-link" href={drillHref('person', r.actorId)}>
                      {r.actorName}
                    </Link>
                  ) : r.kind === 'transfer' ? (
                    <span className="hx-actor">System</span>
                  ) : null;

                return (
                  // Clicking anywhere on the row opens the detail, but the row
                  // is NOT itself a button: `role="button"` makes its children
                  // presentational, which would hide the item/room/actor links
                  // and the whole delta+balance reading from assistive tech.
                  // The explicit "Details" button below is the keyboard and
                  // screen-reader affordance; this handler is for pointer users.
                  <div
                    key={r.id}
                    id={rowDomId(r.id)}
                    className={cls}
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest('a, button')) return;
                      openDetail(r);
                    }}
                  >
                    <span className={`hx-node hx-node--${tone}`} aria-hidden>
                      {nodeIcon(tone)}
                    </span>
                    <div className="hx-ev-body">
                      <div className="hx-ev-top">
                        {r.kind === 'change' && r.itemId ? (
                          <Link href={`/inventory/${r.itemId}`} className="hx-ev-name is-link">
                            {r.name}
                          </Link>
                        ) : (
                          <span className="hx-ev-name">{r.name}</span>
                        )}
                        {r.count && r.count > 1 ? (
                          <span className="hx-badge" title={`${r.count} changes grouped`}>
                            {r.count}×
                          </span>
                        ) : null}
                        <span className="hx-ev-when">
                          {isLatest ? <span className="hx-latest">Latest</span> : null}
                          {mounted ? <span className="hx-ev-rel">{relTime(r.when)}</span> : null}
                          <span className="hx-ev-time">{timeLabel(r.when, mounted)}</span>
                          <button
                            type="button"
                            className="hx-ev-details"
                            aria-label={`View details for ${r.name}`}
                            onClick={() => openDetail(r)}
                          >
                            Details
                          </button>
                        </span>
                      </div>

                      <div className="hx-ev-detail">
                        {r.kind === 'transfer' ? (
                          <>
                            <span className="hx-qty">
                              {r.quantity} {r.quantity === 1 ? 'unit' : 'units'}
                            </span>
                            <span className="hx-route">
                              {r.fromRoomId ? (
                                <Link
                                  className="hx-room is-link"
                                  href={drillHref('location', r.fromRoomId)}
                                >
                                  {r.fromRoomName}
                                </Link>
                              ) : (
                                <span className="hx-room">{r.fromRoomName}</span>
                              )}
                              <span className="hx-route-arrow">→</span>
                              {r.toRoomId ? (
                                <Link
                                  className="hx-room is-link"
                                  href={drillHref('location', r.toRoomId)}
                                >
                                  {r.toRoomName}
                                </Link>
                              ) : (
                                <span className="hx-room">{r.toRoomName}</span>
                              )}
                            </span>
                          </>
                        ) : r.kind === 'camera_info' ? (
                          <>
                            <span className="hx-camera-note">{r.detail}</span>
                            {r.roomId ? (
                              <Link
                                className="hx-room is-link"
                                href={drillHref('location', r.roomId)}
                              >
                                View room
                              </Link>
                            ) : null}
                          </>
                        ) : (
                          <>
                            <span className={`hx-delta hx-delta--${tone}`}>
                              {(r.delta ?? 0) > 0 ? '+' : ''}
                              {r.delta}
                            </span>
                            <BalanceBar before={r.before ?? 0} after={r.after ?? 0} tone={tone} />
                          </>
                        )}
                        <span className={`hx-src hx-src--${tone}`}>
                          {(r.kind === 'change' || r.kind === 'camera_info') &&
                          r.source === 'camera' ? (
                            <IconCamera />
                          ) : null}
                          {r.kind === 'transfer' ? 'Transfer' : r.sourceLabel}
                        </span>
                        {r.undone ? (
                          <span className="hx-badge" title="A correction reversed this entry">
                            Undone
                          </span>
                        ) : null}
                        {actorNode}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>

      <EventDetailDialog row={detailRow} onClose={() => setDetailRow(null)} />
    </div>
  );
}
