/**
 * Tiny inline-SVG chart shared by the Reports hub cards and detail views. Pure and
 * server-renderable — no hooks, no interactivity. Colors come from design.css tokens
 * (pass a CSS custom-property name) so it adapts to dark mode automatically.
 */

import type { SparkKind } from '@/lib/reports/hub';

export type { SparkKind };

interface SparklineProps {
  data: number[];
  kind?: SparkKind;
  /** A design.css color token, e.g. 'var(--pm-teal)'. */
  color?: string;
  width?: number;
  height?: number;
  className?: string;
}

export function Sparkline({
  data,
  kind = 'line',
  color = 'var(--pm-teal)',
  width = 150,
  height = 46,
  className,
}: SparklineProps) {
  if (data.length === 0) {
    return (
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        className={className}
        aria-hidden
      />
    );
  }

  const max = Math.max(1, ...data);
  const pad = 3;
  const innerH = height - pad * 2;

  if (kind === 'bar') {
    const n = data.length;
    const gap = 3;
    const bw = (width - gap * (n - 1)) / n;
    return (
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        className={className}
        aria-hidden
      >
        {data.map((v, i) => {
          const h = Math.max(2, (v / max) * innerH);
          return (
            <rect
              key={i}
              x={i * (bw + gap)}
              y={height - pad - h}
              width={bw}
              height={h}
              rx={Math.min(2, bw / 2)}
              fill={color}
              opacity={0.85}
            />
          );
        })}
      </svg>
    );
  }

  // line / area share the same point math
  const n = data.length;
  const step = n > 1 ? width / (n - 1) : 0;
  const y = (v: number) => pad + (1 - v / max) * innerH;
  const pts = data.map((v, i) => `${i * step},${y(v)}`);
  const line = `M${pts.join(' L')}`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      className={className}
      aria-hidden
    >
      {kind === 'area' && (
        <>
          <defs>
            <linearGradient id={`spk-${gradientId(data)}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.35" />
              <stop offset="100%" stopColor={color} stopOpacity="0" />
            </linearGradient>
          </defs>
          <path
            d={`${line} L${(n - 1) * step},${height} L0,${height} Z`}
            fill={`url(#spk-${gradientId(data)})`}
          />
        </>
      )}
      <path
        d={line}
        fill="none"
        stroke={color}
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// Stable-ish id so multiple area sparklines don't share one gradient def.
function gradientId(data: number[]): string {
  return (
    Math.abs(data.reduce((a, b, i) => a + b * (i + 1), 0))
      .toString(36)
      .slice(0, 6) || '0'
  );
}
