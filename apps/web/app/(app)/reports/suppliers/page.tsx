import Link from 'next/link';
import { requireSession } from '@/lib/auth/session';
import { restockAccessForSession } from '@/lib/buy/restock-preview-access';
import { createClient } from '@/lib/supabase/server';
import { loadSupplierDetail } from '@/lib/reports/detail-load';
import { spendHeadline, spendSuppliers } from '@/lib/reports/spend-report';
import { ReportDetailHeader } from '@/components/reports/report-detail-header';
import { SpendBreakdown } from '@/components/reports/spend-breakdown';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { ReportsUpgrade } from '@/components/reports/reports-upgrade';

export const dynamic = 'force-dynamic';

export default async function SuppliersReportPage() {
  const session = await requireSession();
  const restockEnabled = await restockAccessForSession();
  const supabase = await createClient();
  if ((await loadBillingPlan(supabase, session.organizationId)).plan !== 'pro') {
    return <ReportsUpgrade canManage={session.role !== 'staff'} />;
  }
  const { report, swapsFound } = await loadSupplierDetail(supabase, session.organizationId);
  return (
    <>
      <ReportDetailHeader
        title="Supplier mix"
        subtitle="Where verified purchase spend goes. Original currencies stay separate."
        metric={String(spendSuppliers(report))}
        metricNote="named suppliers · last 30 days"
      />
      <p className="pm-type-callout text-ink-2">
        Verified purchase spend: {spendHeadline(report.current)}
      </p>
      <SpendBreakdown
        metrics={report.current}
        title="By supplier · last 30 days"
        dimension="supplier"
        evidence
      />
      {swapsFound > 0 ? (
        <p className="pm-type-callout text-ink-2">
          Argus found {swapsFound} cheaper {swapsFound === 1 ? 'vendor' : 'vendors'}
          {restockEnabled ? (
            <>
              {' '}
              —{' '}
              <Link className="pm-teal-link" href="/buy">
                review on the Restock board →
              </Link>
            </>
          ) : null}
        </p>
      ) : null}
    </>
  );
}
