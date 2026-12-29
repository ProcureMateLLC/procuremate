import type { DisplaySeverity } from '@/lib/design/severity';
import { SEVERITY_LABEL } from '@/lib/design/severity';

const CLASS: Record<DisplaySeverity, string> = {
  crit: 'is-crit',
  move: 'is-move',
  low: 'is-low',
  ok: 'is-ok',
  // Unmeasured (no target set) reuses the neutral grey "Empty" treatment —
  // calm, and visually distinct from the earned green OK.
  no_target: 'is-empty',
};

export function StatusTag({
  severity,
  label,
  title,
}: {
  severity: DisplaySeverity;
  label?: string;
  /** Spelled-out meaning when the visible label is shortened to just a count. */
  title?: string;
}) {
  return (
    <span className={`pm-tag ${CLASS[severity]}`} title={title} aria-label={title}>
      <span className="pm-dot" aria-hidden />
      {label ?? SEVERITY_LABEL[severity]}
    </span>
  );
}
