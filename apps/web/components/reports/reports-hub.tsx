import Link from 'next/link';
import { I } from '@/components/design/icons';
import { GettingStarted } from '@/components/design/getting-started';
import { PageHeader } from '@/components/design/page-header';
import { Sparkline } from '@/components/reports/sparkline';
import type { ReportCard } from '@/lib/reports/hub';

interface Props {
  orgName: string;
  totalItems: number;
  /**
   * Whether `totalItems` is a real read rather than a failed count coerced
   * to 0 (see `NavStats.totalItemsKnown`). A failed count must never render
   * as "you have nothing" — defaults to `true` for callers that only pass a
   * known-good count.
   */
  totalItemsKnown?: boolean;
  summary: string;
  cards: ReportCard[];
  /** Activity owns the page header when Reports is embedded as one of its views. */
  embedded?: boolean;
  hasPurchasingEvidence?: boolean;
}

const ICON: Record<ReportCard['key'], React.ReactNode> = {
  usage: I.chart,
  savings: I.dollar,
  spend: I.invoice,
  suppliers: I.box,
};

const SPARK_COLOR: Record<ReportCard['accent'], string> = {
  aqua: 'var(--pm-aqua-d)',
  teal: 'var(--pm-teal)',
  violet: 'var(--pm-violet)',
};

/** Tone for the delta chip — direction reads differently per report. */
function pillTone(card: ReportCard): string {
  const tones: Record<ReportCard['deltaTone'], string> = {
    positive: 'is-pos',
    warning: 'is-warn',
    aqua: 'is-aqua',
    violet: 'is-violet',
    neutral: '',
  };
  return tones[card.deltaTone];
}

export function ReportsHub({
  orgName,
  totalItems,
  totalItemsKnown = true,
  summary,
  cards,
  embedded = false,
  hasPurchasingEvidence = false,
}: Props) {
  if (totalItemsKnown && totalItems === 0 && !hasPurchasingEvidence) {
    return (
      <>
        {!embedded ? (
          <PageHeader
            title="Reports"
            subtitle="Usage, savings, spend and supplier mix — at a glance."
          />
        ) : null}
        <GettingStarted
          icon="chart"
          title="Reports light up once you have data"
          description="These pull from your inventory counts and invoices. Add some items and upload an invoice or two — the first useful report builds itself within a day or two of activity."
          actions={[{ label: 'Add an item', href: '/inventory/new', primary: true, icon: 'plus' }]}
        />
      </>
    );
  }

  return (
    <>
      {!embedded ? (
        <PageHeader title="Reports" subtitle="Your last 30 days, in plain English." />
      ) : null}

      <div className="rep-hero">
        <div>
          <div className="rep-hero-lead">This month at a glance</div>
          <div className="rep-hero-big">{summary}</div>
        </div>
      </div>

      <div className="rep-grid">
        {cards.map((card) => (
          <Link key={card.key} href={card.href} className="pm-card rep-card">
            <div className="rep-card-top">
              <span className={`rep-card-ico ${card.accent === 'violet' ? 'is-violet' : ''}`}>
                {ICON[card.key]}
              </span>
              <span className="rep-card-title">{card.title}</span>
            </div>
            <div className="rep-card-row">
              <div className={`rep-card-num ${card.accent === 'teal' ? 'is-teal' : ''}`}>
                {card.metric}
                {card.unit ? <small> {card.unit}</small> : null}
              </div>
              <Sparkline data={card.spark} kind={card.sparkKind} color={SPARK_COLOR[card.accent]} />
            </div>
            <div className="rep-card-take">{card.takeaway}</div>
            <div className="rep-card-foot">
              {card.deltaLabel ? (
                <span className={`pm-pill ${pillTone(card)}`}>{card.deltaLabel}</span>
              ) : (
                <span />
              )}
              <span className="pm-teal-link">Open report →</span>
            </div>
          </Link>
        ))}
      </div>

      <p className="pm-type-callout text-ink-2" style={{ marginTop: 16 }}>
        {orgName} · figures reflect the last 30 days; sparklines show the last 6 months.
      </p>
    </>
  );
}
