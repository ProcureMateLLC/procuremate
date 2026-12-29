interface Segment {
  label: string;
  value: number;
  color: string;
}

interface Props {
  segments: Segment[];
  /** Big number in the hole. */
  centerValue: string;
  centerLabel: string;
  size?: number;
}

/** Share-of-total donut built from stroke-dasharray arcs (no external chart lib). */
export function Donut({ segments, centerValue, centerLabel, size = 150 }: Props) {
  const total = segments.reduce((s, x) => s + x.value, 0) || 1;
  const R = 15.9155; // circumference ≈ 100 → dasharray reads as percentages
  // Each arc starts where the previous one ended. Accumulated in a plain loop
  // before the JSX: reassigning a captured variable inside the render-time map
  // callback is exactly what the compiler rules forbid.
  const arcs: { dash: string; offset: number; color: string }[] = [];
  let offset = 25; // start at 12 o'clock
  for (const seg of segments) {
    const pct = (seg.value / total) * 100;
    arcs.push({ dash: `${pct} ${100 - pct}`, offset, color: seg.color });
    offset -= pct;
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 42 42"
      role="img"
      aria-label={`${centerValue} ${centerLabel}`}
    >
      <circle cx="21" cy="21" r={R} fill="none" stroke="var(--pm-aqua-soft)" strokeWidth="7" />
      {arcs.map((arc, i) => (
        <circle
          key={i}
          cx="21"
          cy="21"
          r={R}
          fill="none"
          stroke={arc.color}
          strokeWidth="7"
          strokeDasharray={arc.dash}
          strokeDashoffset={arc.offset}
          transform="rotate(-90 21 21)"
        />
      ))}
      <text
        x="21"
        y="19.5"
        textAnchor="middle"
        fontSize="3.2"
        fill="var(--pm-ink-3)"
        fontFamily="var(--font-dm-sans), sans-serif"
      >
        {centerLabel}
      </text>
      <text
        x="21"
        y="25"
        textAnchor="middle"
        fontSize="6"
        fontWeight="800"
        fill="var(--pm-ink)"
        fontFamily="var(--font-manrope), sans-serif"
      >
        {centerValue}
      </text>
    </svg>
  );
}
