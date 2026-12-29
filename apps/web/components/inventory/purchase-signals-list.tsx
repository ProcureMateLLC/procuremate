import type { PurchaseSignal, SignalConfidence } from '@/lib/buy-agent/purchase-signals';

/**
 * PM-261 purchase-timing signals, rendered inside PriceMetricsCard's
 * composition slot. Pure presentational server component: action first (what
 * to do), trigger + evidence as the calm supporting line, confidence as a
 * pill. Renders nothing at all when the engine found nothing to say — an
 * empty signal list is a healthy state, not a gap to explain.
 */

const CONFIDENCE_PILL: Record<SignalConfidence, string> = {
  high: 'pm-pill is-pos',
  medium: 'pm-pill is-aqua',
  low: 'pm-pill',
};

// A spike or demand jump wants attention; a good price is a win; the rest are calm.
const KIND_PILL: Record<PurchaseSignal['kind'], string> = {
  price_spike: 'pm-pill is-warn',
  sustained_price_rise: 'pm-pill is-warn',
  good_price: 'pm-pill is-pos',
  usage_spike: 'pm-pill is-warn',
  seasonal_pattern: 'pm-pill is-aqua',
};

const KIND_LABEL: Record<PurchaseSignal['kind'], string> = {
  price_spike: 'Price spike',
  sustained_price_rise: 'Prices climbing',
  good_price: 'Good price',
  usage_spike: 'Demand rising',
  seasonal_pattern: 'Seasonal pattern',
};

export function PurchaseSignalsList({ signals }: { signals: PurchaseSignal[] }) {
  if (signals.length === 0) return null;
  return (
    <div style={{ marginTop: 14, display: 'grid', gap: 10 }}>
      {signals.map((s) => (
        <div key={s.kind} style={{ display: 'grid', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className={KIND_PILL[s.kind]}>{KIND_LABEL[s.kind]}</span>
            <span className={CONFIDENCE_PILL[s.confidence]}>{s.confidence} confidence</span>
            {s.estMonthlyImpactUsd != null && (
              <span style={{ fontSize: 12.5, color: 'var(--pm-ink-2)' }}>
                ~${s.estMonthlyImpactUsd.toFixed(0)}/mo at current usage
              </span>
            )}
          </div>
          <div style={{ fontSize: 13.5, color: 'var(--pm-ink)' }}>{s.action}</div>
          <div style={{ fontSize: 12.5, color: 'var(--pm-ink-3)' }}>
            {s.trigger} {s.evidence.join(' ')}
          </div>
        </div>
      ))}
    </div>
  );
}
