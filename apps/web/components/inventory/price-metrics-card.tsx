import type { ReactNode } from 'react';
import { describeVsUsual, type PriceMetrics, type PriceTrend } from '@/lib/buy-agent/price-metrics';
import { describeBuyTiming } from '@/lib/buy-agent/buy-timing';
import type { BuyTimingReport } from '@/lib/buy-agent/buy-timing-load';
import { describePriceDate } from '@/lib/pricing/price-freshness';

/**
 * Price-history metrics card for the item page's Pricing tab (PM-272, the UI
 * for PM-260's read-only metrics engine). Pure presentational server component
 * — the page loads `PriceMetrics` and passes it in.
 *
 * Pill semantics are the buyer's POV: a rising price is bad (warn), a falling
 * price is good (pos), flat is neutral; `pctFromBaseline` negative = cheaper
 * than the 90-day baseline = good. Thin data degrades to a calm empty state,
 * never an error. `children` is a composition slot so the deferred
 * purchase-timing verdict (rest of PM-260 / PM-261) can drop in later without
 * reshaping the card.
 */
export function PriceMetricsCard({
  metrics,
  timing,
  now,
  children,
}: {
  metrics: PriceMetrics | null;
  /** The clock, as ISO. */
  now: string;
  /** Buy-timing assessment (PM-263) — rendered recommendation-first above the chart. */
  timing?: BuyTimingReport | null;
  children?: ReactNode;
}) {
  // One observation can show a current price but no ranges/trends — the card
  // only earns its footprint at 2+, matching the engine's own thresholds.
  if (!metrics || metrics.sampleSize < 2 || metrics.current == null) {
    return (
      <section className="pm-card is-white" style={{ marginBottom: 18 }}>
        <CardLabel />
        <div style={{ fontSize: 13.5, color: 'var(--pm-ink-2)' }}>
          Not enough price history yet. Metrics build up on their own as invoices are scanned and
          prices are checked — nothing to do here.
        </div>
      </section>
    );
  }

  const { current, low, high, average, median, volatility, lastChange, pctFromBaseline } = metrics;
  const vsUsual = describeVsUsual(pctFromBaseline);
  // Where the current price sits in the observed low→high band (0 = cheapest).
  const rangePos =
    low != null && high != null && high > low
      ? Math.min(100, Math.max(0, ((current - low) / (high - low)) * 100))
      : null;

  return (
    <section className="pm-card is-white" style={{ marginBottom: 18 }}>
      <CardLabel />

      <BuyTimingBanner timing={timing ?? null} />

      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <div
          style={{
            fontSize: 34,
            fontWeight: 800,
            letterSpacing: '-0.03em',
            color: 'var(--pm-navy)',
            lineHeight: 1,
          }}
        >
          {money(current)}
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--pm-ink-3)' }}>
          per unit, landed
          {/* The one price-date wording, as the phone and Deals say it. */}
          {metrics.currentObservedAt
            ? ` · ${describePriceDate(metrics.currentObservedAt, now)}`
            : ''}
        </div>
        {vsUsual !== null && (
          <span
            className={`pm-pill ${pctFromBaseline! < 0 ? 'is-pos' : pctFromBaseline! > 0 ? 'is-warn' : ''}`}
            style={{ marginLeft: 'auto' }}
          >
            {vsUsual}
          </span>
        )}
      </div>

      {rangePos !== null && (
        <div style={{ margin: '16px 0 4px' }}>
          <div
            style={{
              height: 8,
              borderRadius: 4,
              background: 'var(--pm-line-soft)',
              position: 'relative',
            }}
          >
            <div
              style={{
                position: 'absolute',
                left: `${rangePos}%`,
                top: -3,
                bottom: -3,
                width: 2,
                background: 'var(--pm-navy)',
              }}
            />
          </div>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 11,
              color: 'var(--pm-ink-3)',
              marginTop: 4,
            }}
          >
            <span>low {money(low!)}</span>
            <span>high {money(high!)}</span>
          </div>
        </div>
      )}

      <div
        style={{
          display: 'flex',
          gap: 18,
          flexWrap: 'wrap',
          marginTop: 12,
          fontSize: 13,
          color: 'var(--pm-ink-2)',
        }}
      >
        {average != null && (
          <span>
            avg <b style={{ color: 'var(--pm-ink)' }}>{money(average)}</b>
          </span>
        )}
        {median != null && (
          <span>
            median <b style={{ color: 'var(--pm-ink)' }}>{money(median)}</b>
          </span>
        )}
        {volatility != null && (
          <span>
            swings about <b style={{ color: 'var(--pm-ink)' }}>{pct(volatility)}</b> around avg
          </span>
        )}
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 14 }}>
        <TrendPill trend={metrics.trend30} />
        <TrendPill trend={metrics.trend60} />
        <TrendPill trend={metrics.trend90} />
      </div>

      {lastChange && (
        <div style={{ marginTop: 12, fontSize: 12.5, color: 'var(--pm-ink-3)' }}>
          Last change: {money(lastChange.fromPrice)} → {money(lastChange.toPrice)} (
          {signedPct(lastChange.changePct)}) · {shortDate(lastChange.at)}
        </div>
      )}

      {children}
    </section>
  );
}

// Recommendation first, chart second (PM-263): one plain-English line answering
// "should I buy now?", derived from the SAME assessment the Argus chat tool uses
// (describeBuyTiming) so no two surfaces can disagree. Thin data renders nothing —
// the card's own empty state already covers "not enough history".
function BuyTimingBanner({ timing }: { timing: BuyTimingReport | null }) {
  if (!timing || timing.signal === 'insufficient_data') return null;
  const copy = describeBuyTiming(timing, timing.priceContext);
  const urgent =
    timing.signal === 'buy_now' && timing.coverageDays != null && timing.coverageDays <= 7;
  const pill =
    timing.signal === 'buy_now'
      ? urgent
        ? 'is-err'
        : 'is-pos'
      : timing.signal === 'wait'
        ? 'is-aqua'
        : '';
  const note = timing.missingData[0];
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className={`pm-pill ${pill}`}>{copy.headline}</span>
        <span style={{ fontSize: 11.5, color: 'var(--pm-ink-3)' }}>
          {timing.confidence} confidence
        </span>
      </div>
      <div style={{ fontSize: 12.5, color: 'var(--pm-ink-2)', marginTop: 6 }}>{copy.detail}</div>
      {note && (
        <div style={{ fontSize: 11.5, color: 'var(--pm-ink-3)', marginTop: 4 }}>
          Heads up: {note}.
        </div>
      )}
    </div>
  );
}

function CardLabel() {
  return (
    <div
      style={{
        fontSize: 11,
        textTransform: 'uppercase',
        letterSpacing: '.08em',
        fontWeight: 600,
        color: 'var(--pm-ink-3)',
        marginBottom: 12,
      }}
    >
      Price history
    </div>
  );
}

// A window with too little data renders as a quiet "no data" chip, so the
// 30/60/90 row keeps its shape instead of silently losing pills.
function TrendPill({ trend }: { trend: PriceTrend | null }) {
  if (!trend) return null;
  if (trend.direction === 'flat') {
    return <span className="pm-pill">{trend.windowDays}d · steady</span>;
  }
  const rising = trend.direction === 'rising';
  return (
    <span
      className={`pm-pill ${rising ? (trend.changePct >= 0.15 ? 'is-err' : 'is-warn') : 'is-pos'}`}
    >
      {trend.windowDays}d · {rising ? '↑' : '↓'} {pct(Math.abs(trend.changePct))}
    </span>
  );
}

const money = (n: number) => `$${n.toFixed(2)}`;
const pct = (fraction: number) => `${(fraction * 100).toFixed(1).replace(/\.0$/, '')}%`;
const signedPct = (fraction: number) => `${fraction > 0 ? '+' : ''}${(fraction * 100).toFixed(1)}%`;
const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
