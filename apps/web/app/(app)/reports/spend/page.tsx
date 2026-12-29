import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { spendHeadline } from '@/lib/reports/spend-report';
import { ReportDetailHeader } from '@/components/reports/report-detail-header';
import { PageHeader } from '@/components/design/page-header';
import { SpendFilters } from '@/components/reports/spend-filters';
import { SpendExplorer } from '@/components/reports/spend-explorer';
import {
  canReviewSpend,
  loadSpendExplorer,
  type SpendExplorerData,
} from '@/lib/reports/spend-explorer-load';
import { spendScopeFromSearch, type SpendSearch } from '@/lib/reports/spend-scope';
import { SpendReadError } from '@/lib/reports/spend-metrics-load';
import type { SpendRequest } from '@/lib/reports/spend-metrics';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { ReportsUpgrade } from '@/components/reports/reports-upgrade';
import { PurchaseImportPreview } from '@/components/reports/purchase-import-preview';
import { PurchaseReviewPanel } from '@/components/reports/purchase-review-panel';
import { SourceHealthPanel } from '@/components/reports/source-health';
import { loadSourceHealth, type SourceHealth } from '@/lib/sources/processing';
import { listPurchaseFiles, type SavedPurchaseFile } from '@/lib/sources/purchase-files';

export const dynamic = 'force-dynamic';

export default async function SpendReportPage(props: { searchParams?: Promise<SpendSearch> }) {
  const session = await requireSession();
  const supabase = await createClient();
  if ((await loadBillingPlan(supabase, session.organizationId)).plan !== 'pro') {
    return <ReportsUpgrade canManage={session.role !== 'staff'} />;
  }
  const params = (await props.searchParams) ?? {};
  let scope: SpendRequest;
  try {
    scope = spendScopeFromSearch(params);
  } catch {
    return (
      <section className="pm-home-card">
        <PageHeader title="Spend filters need attention" />
        <p role="alert">Choose valid dates, timezone and product/buyer filters.</p>
        <a className="pm-btn" href="/reports/spend">
          Clear filters
        </a>
      </section>
    );
  }
  let data: SpendExplorerData;
  let canReview = false;
  try {
    canReview = await canReviewSpend(supabase, session);
    data = await loadSpendExplorer(supabase, session.organizationId, scope, canReview);
  } catch (error) {
    return (
      <section className="pm-home-card">
        <PageHeader title="Spend unavailable" />
        <p role="alert">
          {error instanceof SpendReadError
            ? error.message
            : 'Spend could not be loaded. Your filters have been kept; reload to try again.'}
        </p>
        <a
          className="pm-btn"
          href={
            '/reports/spend?' +
            new URLSearchParams(
              Object.entries(params).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            ).toString()
          }
        >
          Retry this report
        </a>
        <a className="pm-teal-link" href="/reports/spend">
          Clear filters
        </a>
      </section>
    );
  }
  let sources: SourceHealth = [];
  let sourceHealthUnavailable = false;
  let savedFiles: SavedPurchaseFile[] = [];
  if (canReview) {
    try {
      [sources, savedFiles] = await Promise.all([
        loadSourceHealth(supabase),
        listPurchaseFiles(supabase),
      ]);
    } catch {
      sourceHealthUnavailable = true;
    }
  }
  return (
    <>
      <ReportDetailHeader
        title="Spend"
        subtitle="Captured spend from verified purchases, less linked supplier credits. Payments and orders stay separate."
        metric={spendHeadline(data.current)}
        metricNote="captured spend · selected scope"
      />
      <SpendFilters
        key={JSON.stringify(scope)}
        scope={scope}
        options={data.options}
        custom={params.period === 'custom'}
      />
      <SpendExplorer key={data.current.fingerprint} data={data} />
      {canReview && <PurchaseImportPreview savedFiles={savedFiles} />}
      {canReview && <PurchaseReviewPanel />}
      {canReview && <SourceHealthPanel sources={sources} unavailable={sourceHealthUnavailable} />}
    </>
  );
}
