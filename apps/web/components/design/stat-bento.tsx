import type { ReactNode } from 'react';

type BentoTone = 'default' | 'warn' | 'err' | 'pos' | 'aqua';

export interface BentoStat {
  label: string;
  value: ReactNode;
  /** Colors the number: err (red), warn (amber), pos (green), aqua (navy). */
  tone?: BentoTone;
  /**
   * Render the value as wrapping text rather than a large headline number — for
   * textual stats like "Name · 5 days ago" whose long values (e.g. an email)
   * would otherwise overflow the big-number cell.
   */
  text?: boolean;
}

/**
 * A single bordered bar split into equal cells by hairline dividers, each cell
 * a large stat number over a muted label — read at a glance in one row (the
 * room detail summary). A stat can be colored by `tone`. Pass 2–4 stats; cells
 * flex.
 */
export function StatBento({ stats }: { stats: BentoStat[] }) {
  return (
    <div className="pm-bento" role="group">
      {stats.map((s) => (
        <div
          key={s.label}
          className={`pm-bento-cell ${s.tone && s.tone !== 'default' ? `is-${s.tone}` : ''}`}
        >
          <span className={`pm-bento-value ${s.text ? 'is-text' : ''}`}>{s.value}</span>
          <span className="pm-bento-label">{s.label}</span>
        </div>
      ))}
    </div>
  );
}
