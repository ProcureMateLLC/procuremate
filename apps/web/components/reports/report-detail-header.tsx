import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';

interface Props {
  title: string;
  subtitle: string;
  /** Big headline metric, pre-formatted. */
  metric: string;
  metricNote?: string;
  /** Render the metric in teal (savings). */
  teal?: boolean;
}

/** Shared header for a Reports detail view: back link, title, hero metric. */
export function ReportDetailHeader({ title, subtitle, metric, metricNote, teal }: Props) {
  return (
    <>
      <PageHeader
        back={<BackLink href="/timeline?tab=reports" label="All reports" />}
        title={title}
        subtitle={subtitle}
      />
      <div
        className="rep-hero-big"
        style={{ marginTop: 12, color: teal ? 'var(--pm-teal)' : undefined, fontSize: 36 }}
      >
        {metric}
        {metricNote ? (
          <span style={{ fontSize: 15, color: 'var(--pm-ink-3)', fontWeight: 600 }}>
            {' '}
            {metricNote}
          </span>
        ) : null}
      </div>
    </>
  );
}
