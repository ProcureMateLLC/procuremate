import Link from 'next/link';
import { requireSession } from '@/lib/auth/session';
import { restockAccessForSession } from '@/lib/buy/restock-preview-access';
import { createClient } from '@/lib/supabase/server';
import { listPastOrders } from '@/lib/recommendations/reads';
import { loadRealizedSavings } from '@/lib/reports/realized-savings-load';
import { toSavingsInput } from '@/lib/reports/realized-savings';
import { fmtCompactMoney } from '@/lib/reports/hub';
import { firstOfMonth, monthLabels } from '@/lib/reports/windows';
import { ReportDetailHeader } from '@/components/reports/report-detail-header';
import { MonthlyChart } from '@/components/reports/monthly-chart';
import { CategoryIcon, categoryKeyFor } from '@/components/inventory/category-icon';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { ReportsUpgrade } from '@/components/reports/reports-upgrade';

export const dynamic = 'force-dynamic';

function relDate(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const days = Math.floor(ms / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days}d ago`;
  return `${Math.round(days / 30)}mo ago`;
}

// Savings is grounded in REAL prices only — verified invoice prices and the manual
// unit_cost baseline, valued against confirmed vendor deliveries (PM-256, the pure
// realized-savings engine). The buy-agent's forward-looking research estimates
// (est_annual_savings) are never counted here — only money we can prove was saved.
export default async function SavingsReportPage() {
  const session = await requireSession();
  // Restock is team-only for now, so the link out to the board is withheld
  // rather than pointing a reader at the coming-soon panel.
  const restockEnabled = await restockAccessForSession();
  const supabase = await createClient();
  if ((await loadBillingPlan(supabase, session.organizationId)).plan !== 'pro') {
    return <ReportsUpgrade canManage={session.role !== 'staff'} />;
  }
  const now = new Date();

  const [realized, pastOrders] = await Promise.all([
    loadRealizedSavings(supabase, session.organizationId, now),
    listPastOrders(supabase, session.organizationId),
  ]);

  const hasSavings = realized.total > 0 && realized.byItem.length > 0;
  const monthly = toSavingsInput(realized, now).monthly;
  const monthLabelsList = monthLabels(firstOfMonth(5));
  const maxItem = Math.max(1, ...realized.byItem.map((i) => i.saved));

  return (
    <>
      <ReportDetailHeader
        title="Savings"
        subtitle="Real savings, from prices we can verify."
        metric={fmtCompactMoney(realized.total)}
        metricNote="saved · last 12 months"
        teal
      />

      {hasSavings ? (
        <>
          <div
            className="pm-card"
            style={{ padding: '18px 20px', marginTop: 16, marginBottom: 18 }}
          >
            <div className="pm-seclab" style={{ marginTop: 0 }}>
              <span>Savings · last 6 months</span>
            </div>
            <MonthlyChart
              data={monthly}
              labels={monthLabelsList}
              kind="bar"
              color="var(--pm-teal)"
              format={fmtCompactMoney}
            />
          </div>

          <div className="pm-card" style={{ padding: '18px 20px' }}>
            <div className="pm-seclab" style={{ marginTop: 0 }}>
              <span>Saved by item · last 12 months</span>
            </div>
            <div className="rep-vlist">
              {realized.byItem.map((it) => (
                <div className="rep-vrow" key={it.itemId}>
                  <Link
                    href={`/inventory/${it.itemId}`}
                    className="rep-vrow-name"
                    title={it.itemName}
                    style={{ color: 'inherit' }}
                  >
                    {it.itemName}
                  </Link>
                  <span className="rep-vrow-bar">
                    <span
                      className="rep-vrow-fill"
                      style={{
                        width: `${Math.max(4, (it.saved / maxItem) * 100)}%`,
                        background: 'var(--pm-teal)',
                      }}
                    />
                  </span>
                  <span className="rep-vrow-val">{fmtCompactMoney(it.saved)}</span>
                </div>
              ))}
            </div>
            <p className="pm-type-callout text-ink-2" style={{ marginTop: 12 }}>
              We value each confirmed delivery by the verified price drop for that item — the
              invoice price you paid before versus the new one.
            </p>
          </div>
        </>
      ) : (
        <div style={{ marginTop: 16 }}>
          <p className="pm-type-callout text-ink-2" style={{ marginBottom: 14, maxWidth: 560 }}>
            Savings here come from prices you can verify — your uploaded <strong>invoices</strong>{' '}
            and prices you enter for items. We don&apos;t count research estimates as money saved,
            so this stays at <strong>$0</strong> until there&apos;s a real price to compare against.
          </p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <Link className="pm-btn is-primary" href="/inventory?add=1">
              Upload an invoice
            </Link>
            <Link className="pm-btn" href="/inventory">
              Add item prices
            </Link>
          </div>
        </div>
      )}

      {pastOrders.items.length > 0 ? (
        <>
          <div className="pm-seclab">
            <span>Recent vendor selections · purchase unverified</span>
            {restockEnabled ? (
              <Link className="pm-teal-link" href="/buy?tab=past-orders">
                All past orders
              </Link>
            ) : null}
          </div>
          <div className="pm-list">
            {pastOrders.items.slice(0, 8).map((o) => {
              const name = o.inventory_items?.display_name ?? 'item';
              const vendor = o.suggested_vendor?.name ?? null;
              const catKey = categoryKeyFor(o.inventory_items?.category, name);
              const when = relDate(o.accepted_at ?? o.updated_at);
              // source_url is web-research-derived — only render http(s) hrefs (blocks
              // javascript:/data: URI XSS). Same guard as past-orders-tab.
              const safeSource =
                o.source_url && /^https?:\/\//i.test(o.source_url) ? o.source_url : null;
              return (
                <div className="pm-lcard" key={o.id} style={{ cursor: 'default' }}>
                  <span className="pm-lthumb" aria-hidden>
                    <CategoryIcon id={catKey} size={24} />
                  </span>
                  <div>
                    <Link
                      href={`/inventory/${o.inventory_item_id}`}
                      className="pm-iname"
                      style={{ color: 'inherit' }}
                    >
                      {name}
                    </Link>
                    <div className="pm-isub">
                      {vendor ? `Selected ${vendor}` : 'Recommendation accepted'} · {when}
                    </div>
                  </div>
                  <div className="pm-kv">
                    <div className="pm-kv-k">Suggested price</div>
                    <div className="pm-kv-v">${o.suggested_unit_price.toFixed(2)}/unit</div>
                  </div>
                  <span />
                  {safeSource ? (
                    <a
                      className="pm-teal-link"
                      href={safeSource}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      View ↗
                    </a>
                  ) : (
                    <span />
                  )}
                </div>
              );
            })}
          </div>
          <p className="pm-type-callout text-ink-2" style={{ marginTop: 12 }}>
            These accepted recommendations are not verified purchases. They do not count toward
            verified spend until purchase evidence is confirmed.
          </p>
        </>
      ) : null}
    </>
  );
}
