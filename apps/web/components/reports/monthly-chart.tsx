import { Sparkline, type SparkKind } from '@/components/reports/sparkline';

interface Props {
  data: number[];
  labels: string[];
  kind?: SparkKind;
  color?: string;
  /** Format a value for the y-peak caption. */
  format?: (n: number) => string;
}

/** A larger labeled monthly chart for detail views, built on the shared Sparkline. */
export function MonthlyChart({
  data,
  labels,
  kind = 'bar',
  color = 'var(--pm-teal)',
  format,
}: Props) {
  const peak = data.length ? Math.max(...data) : 0;
  return (
    <div>
      <Sparkline
        data={data}
        kind={kind}
        color={color}
        width={620}
        height={170}
        className="rep-chart-svg"
      />
      <div className="rep-chart-axis">
        {labels.map((l, i) => (
          <span key={i}>{l}</span>
        ))}
      </div>
      {format && peak > 0 ? (
        <div className="pm-type-callout text-ink-2" style={{ marginTop: 6 }}>
          Peak month: {format(peak)}
        </div>
      ) : null}
    </div>
  );
}
