import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { loadUsageDetail } from '@/lib/reports/detail-load';
import { fmtCompactMoney, fmtCount, pctDelta } from '@/lib/reports/hub';
import { ReportDetailHeader } from '@/components/reports/report-detail-header';
import { MonthlyChart } from '@/components/reports/monthly-chart';
import { consumptionCoverageLabel } from '@/lib/buy-agent/consumption-coverage';

export const dynamic = 'force-dynamic';

export default async function UsageReportPage() {
  const session = await requireSession();
  const supabase = await createClient();
  const d = await loadUsageDetail(supabase, session.organizationId);

  const delta = d.comparablePeriods ? pctDelta(d.units30d, d.prevUnits30d) : null;
  const maxQty = Math.max(1, ...d.topItems.map((t) => t.qty));
  const maxSpend = Math.max(1, ...d.topBySpend.map((t) => t.spend));
  const priced = d.spend30d > 0;

  return (
    <>
      <ReportDetailHeader
        title="Usage & consumption"
        subtitle={
          priced
            ? "What's leaving the shelves, by quantity and by cost at your item prices."
            : "What's leaving the shelves, by quantity. Add item prices to see consumption in dollars."
        }
        metric={fmtCount(d.units30d)}
        metricNote="recorded units used · last 30 days"
      />
      <p className="pm-type-callout mt-2 text-ink-2">{consumptionCoverageLabel(d.coverage)}</p>
      <p className="pm-type-callout mt-2 text-ink-2">
        Source dates determine the period. Transfers, corrections and reversed changes are excluded.
        Empty days do not prove zero use.
      </p>
      {priced && (
        <p className="pm-type-callout mt-2 text-ink-2">
          Value below estimates consumed stock at current item prices; unpriced stock is excluded.
          Verified purchases are in the Spend report.
        </p>
      )}

      <div className="rep-detail-sub">
        <div className="rep-detail-stat">
          <div className="rep-detail-stat-l">vs. previous 30 days</div>
          <div className="rep-detail-stat-v">
            {delta === null ? '—' : `${delta > 0 ? '+' : ''}${delta}%`}
          </div>
        </div>
        <div className="rep-detail-stat">
          <div className="rep-detail-stat-l">
            {priced ? 'Estimated stock value used' : 'Distinct items used'}
          </div>
          <div className="rep-detail-stat-v">
            {priced ? fmtCompactMoney(d.spend30d) : d.topItems.length}
          </div>
        </div>
        <div className="rep-detail-stat">
          <div className="rep-detail-stat-l">Top item</div>
          <div className="rep-detail-stat-v">{d.topItems[0]?.name ?? '—'}</div>
        </div>
      </div>

      <div className="pm-card" style={{ padding: '18px 20px', marginBottom: 18 }}>
        <div className="pm-seclab" style={{ marginTop: 0 }}>
          <span>Recorded units used · last 6 months</span>
        </div>
        <MonthlyChart
          data={d.monthlyUnits}
          labels={d.monthLabels}
          kind="bar"
          color="var(--pm-aqua-d)"
          format={fmtCount}
        />
      </div>

      <div className="pm-card" style={{ padding: '18px 20px' }}>
        <div className="pm-seclab" style={{ marginTop: 0 }}>
          <span>Top items by usage · last 30 days</span>
        </div>
        {d.topItems.length === 0 ? (
          <p className="pm-type-callout mt-2 text-ink-2">
            No consumption recorded in this window yet.
          </p>
        ) : (
          <div className="rep-vlist">
            {d.topItems.map((t) => (
              <div className="rep-vrow" key={t.name}>
                <span className="rep-vrow-name" title={t.name}>
                  {t.name}
                </span>
                <span className="rep-vrow-bar">
                  <span
                    className="rep-vrow-fill"
                    style={{ width: `${Math.max(4, (t.qty / maxQty) * 100)}%` }}
                  />
                </span>
                <span className="rep-vrow-val">
                  {fmtCount(t.qty)}
                  {t.spend > 0 && (
                    <span style={{ color: 'var(--pm-ink-3)', fontWeight: 500 }}>
                      {' · '}
                      {fmtCompactMoney(t.spend)}
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {d.topBySpend.length > 0 && (
        <div className="pm-card" style={{ padding: '18px 20px', marginTop: 18 }}>
          <div className="pm-seclab" style={{ marginTop: 0 }}>
            <span>Top items by estimated stock value used · last 30 days</span>
          </div>
          <div className="rep-vlist">
            {d.topBySpend.map((t) => (
              <div className="rep-vrow" key={t.name}>
                <span className="rep-vrow-name" title={t.name}>
                  {t.name}
                </span>
                <span className="rep-vrow-bar">
                  <span
                    className="rep-vrow-fill"
                    style={{
                      width: `${Math.max(4, (t.spend / maxSpend) * 100)}%`,
                      background: 'var(--pm-violet)',
                    }}
                  />
                </span>
                <span className="rep-vrow-val">{fmtCompactMoney(t.spend)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
