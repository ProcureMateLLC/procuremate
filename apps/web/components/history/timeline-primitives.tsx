/**
 * Shared presentation atoms for the two `hx-*` timelines — the org History tab
 * (`history-timeline.tsx`) and the per-item Inventory timeline
 * (`components/inventory/inventory-timeline.tsx`). Both render the same node
 * glyphs, balance mini-bar and compact relative time; keeping one copy here is
 * what stops the two surfaces from drifting apart.
 */

/** Direction of a timeline row. The inventory timeline uses the subset without `adjust`. */
export type NodeTone = 'in' | 'out' | 'move' | 'adjust' | 'neutral';

// Relative "when" — only render after mount (depends on Date.now(), which would
// otherwise mismatch the server-rendered HTML on hydration).
export function relTime(iso: string): string {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  const w = Math.floor(d / 7);
  if (w < 5) return `${w}w ago`;
  return `${Math.floor(d / 30)}mo ago`;
}

// ── Inline icons (kept tiny so they read at node size) ───────────────────────
export function IconArrowUp() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M12 19V5M12 5l-6 6M12 5l6 6"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
export function IconArrowDown() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M12 5v14M12 19l6-6M12 19l-6-6"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
export function IconMove() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M4 12h15M14 7l5 5-5 5"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
export function IconDot() {
  return (
    <svg width="9" height="9" viewBox="0 0 24 24" aria-hidden>
      <circle cx="12" cy="12" r="6" fill="currentColor" />
    </svg>
  );
}

export function nodeIcon(tone: NodeTone) {
  if (tone === 'in') return <IconArrowUp />;
  if (tone === 'out') return <IconArrowDown />;
  if (tone === 'move') return <IconMove />;
  // 'adjust' and 'neutral' both read as a dot.
  return <IconDot />;
}

// Balance mini-bar: grey track for the shared min, a tinted extension for the
// delta. Caps the visual at a sane max so a 1→700 jump doesn't blow the row out.
export function BalanceBar({
  before,
  after,
  tone,
}: {
  before: number;
  after: number;
  tone: NodeTone;
}) {
  const lo = Math.min(before, after);
  const hi = Math.max(before, after);
  const max = Math.max(hi, 1);
  const basePct = Math.round((lo / max) * 100);
  const deltaPct = hi === lo ? 0 : Math.max(Math.round(((hi - lo) / max) * 100), 4);
  return (
    <span className="hx-bal" title={`${before} → ${after}`}>
      <span className="hx-bal-track">
        <span className="hx-bal-base" style={{ width: `${basePct}%` }} />
        <span className={`hx-bal-delta hx-bal-delta--${tone}`} style={{ width: `${deltaPct}%` }} />
      </span>
      <span className="hx-bal-nums tabular-nums">
        {before} <span className="hx-bal-arrow">→</span> {after}
      </span>
    </span>
  );
}
